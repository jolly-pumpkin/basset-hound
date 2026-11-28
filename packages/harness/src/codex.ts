// codex adapter. Flags verified against codex-cli 0.172.0 (docs/harness.md):
//   codex exec - --json -o <final.txt> --output-schema <file> --sandbox read-only|workspace-write
//              --skip-git-repo-check [-m model];  resume: codex exec resume <thread_id> -
// MCP comes from a per-run CODEX_HOME/config.toml ([mcp_servers.<name>] url, bearer_token_env_var,
// enabled_tools). Codex streams token counts but not cost, so the spend cap is by timeout only.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HarnessCapabilities, JobSpec } from '@basset/plugin-api';
import { BaseAdapter, type Attempt, type BaseAdapterOptions, type ParsedRun, type PreparedFiles, type StreamState } from './base.ts';
import type { ProcessSpec } from './process.ts';
import { isMcpTool, wireToolName } from './tools.ts';

/** Roles that may write in their workdir; everything else runs read-only. */
const WRITE_ROLES = new Set(['fix', 'revise']);

export function userCodexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

function tomlString(s: string): string { return JSON.stringify(s); }

export class CodexAdapter extends BaseAdapter {
  readonly name = 'codex';

  constructor(opts: BaseAdapterOptions = {}) { super('codex', opts); }

  async capabilities(): Promise<HarnessCapabilities> {
    return { headless: true, mcp: true, schemaFlag: 'accepted', reportsCost: false, resume: true, attach: false };
  }

  async health() {
    try {
      const version = execFileSync(this.bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).trim();
      let status = '';
      try {
        status = execFileSync(this.bin, ['login', 'status'], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { status = String((e as { stdout?: string }).stdout ?? ''); }
      const ok = /logged in/i.test(status) && !/not logged in/i.test(status);
      return { ok, version, detail: ok ? status.trim().split('\n').at(-1) : 'not logged in (run codex login)' };
    } catch (e) {
      return { ok: false, detail: `codex CLI unavailable: ${(e as Error).message.split('\n')[0]}` };
    }
  }

  protected prepare(spec: JobSpec, dir: string): PreparedFiles {
    const home = join(dir, 'codex-home');
    mkdirSync(home, { recursive: true });
    // The CLI's own login (codex login) lives in auth.json under the user's CODEX_HOME; the per-run
    // home gets a copy so the run is signed in while the MCP config stays per run.
    const login = join(userCodexHome(), 'auth.json');
    if (existsSync(login)) copyFileSync(login, join(home, 'auth.json'));
    const extraEnv: Record<string, string> = { CODEX_HOME: home };
    const lines: string[] = [];
    const mcpTools = spec.allowedTools.filter(isMcpTool).map(wireToolName);
    spec.mcpServers.forEach((s, i) => {
      lines.push(`[mcp_servers.${s.name}]`);
      if (s.url) {
        lines.push(`url = ${tomlString(s.url)}`);
        const auth = s.headers?.Authorization ?? s.headers?.authorization;
        if (auth?.startsWith('Bearer ')) {
          const envName = `BASSET_MCP_TOKEN_${i}`;
          extraEnv[envName] = auth.slice('Bearer '.length);
          lines.push(`bearer_token_env_var = ${tomlString(envName)}`);
        }
      } else if (s.command) {
        lines.push(`command = ${tomlString(s.command)}`);
        lines.push(`args = [${(s.args ?? []).map(tomlString).join(', ')}]`);
      }
      lines.push(`enabled_tools = [${mcpTools.map(tomlString).join(', ')}]`, '');
    });
    writeFileSync(join(home, 'config.toml'), lines.join('\n'));
    const schemaPath = join(dir, 'schema.json');
    writeFileSync(schemaPath, JSON.stringify(spec.resultSchema));
    return { dir, schemaPath, mcpConfigPath: join(home, 'config.toml'), extraEnv, scratch: {} };
  }

  protected invocation(spec: JobSpec, files: PreparedFiles, attempt: Attempt): ProcessSpec {
    const finalPath = join(files.dir, `final-${attempt.n}.txt`);
    files.scratch.finalPath = finalPath;
    const common = ['--json', '-o', finalPath, '--output-schema', files.schemaPath, '--skip-git-repo-check'];
    if (spec.model) common.push('-m', spec.model);
    const sandbox = WRITE_ROLES.has(spec.role) ? 'workspace-write' : 'read-only';
    let args: string[];
    let stdin = spec.input;
    if (attempt.repair?.sessionId) {
      args = ['exec', 'resume', attempt.repair.sessionId, '-', ...common];
      stdin = attempt.repair.message;
    } else {
      args = ['exec', '-', '--sandbox', sandbox, ...common];
      if (attempt.repair) stdin = `${spec.input}\n\n${attempt.repair.message}`;
    }
    return { cmd: this.bin, args, cwd: spec.workdir, env: { ...spec.env, ...files.extraEnv }, stdin };
  }

  protected observe(_line: string, _state: StreamState): void { /* codex reports no cost */ }

  protected parse(stdout: string[], files: PreparedFiles): ParsedRun {
    let sessionId: string | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let lastAgentText = '';
    const denied: string[] = [];
    for (const line of stdout) {
      if (!line.startsWith('{')) continue;
      let e: Record<string, unknown>;
      try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (e.type === 'thread.started' && typeof e.thread_id === 'string') sessionId = e.thread_id;
      if (e.type === 'turn.completed') {
        const u = (e.usage ?? {}) as Record<string, number | undefined>;
        inputTokens = (inputTokens ?? 0) + (u.input_tokens ?? 0);
        outputTokens = (outputTokens ?? 0) + (u.output_tokens ?? 0);
      }
      const item = e.item as { type?: string; text?: string; status?: string; tool?: string; error?: unknown } | undefined;
      if (e.type === 'item.completed' && item?.type === 'agent_message' && item.text) lastAgentText = item.text;
      if (e.type === 'item.completed' && item?.type === 'mcp_tool_call' && item.status === 'failed') {
        denied.push(item.tool ?? '?');
      }
    }
    // -o writes the last message; prefer it when present.
    let finalMessage = lastAgentText;
    const p = files.scratch.finalPath;
    if (p && existsSync(p)) finalMessage = readFileSync(p, 'utf8');
    return { finalMessage, sessionId, inputTokens, outputTokens, deniedTools: denied };
  }
}
