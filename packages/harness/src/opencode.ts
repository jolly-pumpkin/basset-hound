// opencode adapter. Flags verified against opencode 1.19.6 (`opencode run --help`, `opencode debug
// config`, and the installed binary's JSON event writer; docs/harness.md):
//   opencode run --format json [-m provider/model] [-s <session id>] "<input>"
// Events are JSON lines {type, timestamp, sessionID, part|error}: step_start, text (part.text),
// tool_use, step_finish (part.cost, part.tokens), error. No schema flag: the prompt carries the
// <output> block and the core validates. MCP and permissions come from a per-run config file
// (OPENCODE_CONFIG), and the CLI's own login (`opencode auth login`, auth.json) is copied into a
// per-run data directory (XDG_DATA_HOME). Project config in the workdir is ignored, so a target
// repo cannot add MCP servers or loosen permissions.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HarnessCapabilities, JobSpec } from '@basset/plugin-api';
import { BaseAdapter, type Attempt, type BaseAdapterOptions, type ParsedRun, type PreparedFiles, type StreamState } from './base.ts';
import type { ProcessSpec } from './process.ts';
import { isMcpTool, wireToolName } from './tools.ts';

/** Roles that may edit files and run commands in their workdir (inside the fix sandbox). */
const WRITE_ROLES = new Set(['fix', 'revise']);

/** Where `opencode auth login` keeps credentials (XDG data dir). */
export function userOpencodeData(): string {
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode');
}

export class OpencodeAdapter extends BaseAdapter {
  readonly name = 'opencode';

  constructor(opts: BaseAdapterOptions = {}) { super('opencode', opts); }

  async capabilities(): Promise<HarnessCapabilities> {
    return { headless: true, mcp: true, schemaFlag: 'none', reportsCost: true, resume: true, attach: false };
  }

  async health() {
    let version: string;
    try {
      version = execFileSync(this.bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).trim();
    } catch (e) {
      return { ok: false, detail: `opencode CLI unavailable: ${(e as Error).message.split('\n')[0]}` };
    }
    // `opencode auth list` prints "<n> credentials" for the stored logins (API keys in the
    // environment are listed separately and are not used: harnesses run on their own login).
    const auth = join(userOpencodeData(), 'auth.json');
    let listed = '';
    try {
      listed = execFileSync(this.bin, ['auth', 'list'], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '', HOME: homedir(), ...(process.env.XDG_DATA_HOME ? { XDG_DATA_HOME: process.env.XDG_DATA_HOME } : {}) } });
    } catch (e) { listed = String((e as { stdout?: string }).stdout ?? ''); }
    const n = Number(/(\d+)\s+credentials?/.exec(listed.replace(/\x1b\[[0-9;]*m/g, ''))?.[1] ?? 0);
    return n > 0 && existsSync(auth)
      ? { ok: true, version, detail: `signed in (${n} stored credential${n === 1 ? '' : 's'})` }
      : { ok: false, version, detail: 'not signed in (run opencode auth login)' };
  }

  protected prepare(spec: JobSpec, dir: string): PreparedFiles {
    const data = join(dir, 'opencode-data');
    mkdirSync(join(data, 'opencode'), { recursive: true });
    const login = join(userOpencodeData(), 'auth.json');
    if (existsSync(login)) copyFileSync(login, join(data, 'opencode', 'auth.json'));
    const extraEnv: Record<string, string> = {
      OPENCODE_CONFIG: join(dir, 'opencode.json'), XDG_DATA_HOME: data,
      OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
    };
    // MCP servers; the role token goes through an env var, never into the file ({env:NAME}).
    const mcp: Record<string, unknown> = {};
    const permission: Record<string, string> = WRITE_ROLES.has(spec.role)
      ? { edit: 'allow', bash: 'allow', webfetch: 'deny' }
      : { edit: 'deny', bash: 'deny', webfetch: 'deny' };
    spec.mcpServers.forEach((s, i) => {
      if (s.url) {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(s.headers ?? {})) {
          const envName = `BASSET_MCP_HEADER_${i}_${k.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;
          extraEnv[envName] = v;
          headers[k] = `{env:${envName}}`;
        }
        mcp[s.name] = { type: 'remote', url: s.url, headers, enabled: true };
      } else if (s.command) {
        mcp[s.name] = { type: 'local', command: [s.command, ...(s.args ?? [])], environment: s.env ?? {}, enabled: true };
      }
      // Only the role's MCP tools may run: everything from the server is denied, then each allowed tool allowed.
      permission[`${s.name}_*`] = 'deny';
      for (const t of spec.allowedTools.filter(isMcpTool)) permission[`${s.name}_${wireToolName(t)}`] = 'allow';
    });
    for (const t of spec.allowedTools.filter((x) => !isMcpTool(x))) permission[t] = 'allow';
    writeFileSync(extraEnv.OPENCODE_CONFIG!, JSON.stringify({
      $schema: 'https://opencode.ai/config.json', mcp, permission, autoupdate: false, share: 'disabled',
    }, null, 2));
    const schemaPath = join(dir, 'schema.json');
    writeFileSync(schemaPath, JSON.stringify(spec.resultSchema));
    return { dir, schemaPath, mcpConfigPath: extraEnv.OPENCODE_CONFIG!, extraEnv, scratch: {} };
  }

  protected invocation(spec: JobSpec, files: PreparedFiles, attempt: Attempt): ProcessSpec {
    const args = ['run', '--format', 'json'];
    if (spec.model) args.push('-m', spec.model);
    let message = spec.input;
    if (attempt.repair?.sessionId) { args.push('-s', attempt.repair.sessionId); message = attempt.repair.message; }
    else if (attempt.repair) message = `${spec.input}\n\n${attempt.repair.message}`;
    // The message is positional (inputs always start with <inputs>, never with '-').
    args.push(message);
    return { cmd: this.bin, args, cwd: spec.workdir, env: { ...spec.env, ...files.extraEnv } };
  }

  protected observe(line: string, state: StreamState): void {
    if (!line.startsWith('{')) return;
    try {
      const e = JSON.parse(line) as { type?: string; part?: { cost?: number } };
      if (e.type === 'step_finish' && typeof e.part?.cost === 'number') state.costUsd = (state.costUsd ?? 0) + e.part.cost;
    } catch { /* not an event */ }
  }

  protected parse(stdout: string[], _files: PreparedFiles): ParsedRun {
    let sessionId: string | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let costUsd: number | undefined;
    const texts: string[] = [];
    const denied: string[] = [];
    for (const line of stdout) {
      if (!line.startsWith('{')) continue;
      let e: { type?: string; sessionID?: string; part?: Record<string, unknown>; error?: unknown };
      try { e = JSON.parse(line) as typeof e; } catch { continue; }
      if (typeof e.sessionID === 'string') sessionId = e.sessionID;
      const part = e.part ?? {};
      if (e.type === 'text' && typeof part.text === 'string') texts.push(part.text);
      if (e.type === 'step_finish') {
        const t = (part.tokens ?? {}) as { input?: number; output?: number };
        inputTokens = (inputTokens ?? 0) + (t.input ?? 0);
        outputTokens = (outputTokens ?? 0) + (t.output ?? 0);
        if (typeof part.cost === 'number') costUsd = (costUsd ?? 0) + part.cost;
      }
      if (e.type === 'tool_use') {
        const st = part.state as { status?: string; error?: string } | undefined;
        if (st?.status === 'error' && /denied|not allowed|permission/i.test(st.error ?? '')) denied.push(String(part.tool ?? '?'));
      }
    }
    return { finalMessage: texts.at(-1) ?? '', sessionId, inputTokens, outputTokens, costUsd, deniedTools: denied };
  }
}
