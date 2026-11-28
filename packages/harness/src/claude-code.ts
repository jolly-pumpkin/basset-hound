// claude-code adapter. Flags verified against Claude Code 2.1.332 (docs/harness.md):
//   claude -p --output-format stream-json --verbose --json-schema '<schema>' --strict-mcp-config
//          --mcp-config <file> --allowedTools <list> [--max-budget-usd n] [--model m] [--resume id]
// The input goes on stdin. The final `result` event carries structured_output (absent when the
// run declined), session_id, total_cost_usd and usage.
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { HarnessCapabilities, JobSpec } from '@basset/plugin-api';
import { BaseAdapter, type Attempt, type BaseAdapterOptions, type ParsedRun, type PreparedFiles, type StreamState } from './base.ts';
import type { ProcessSpec } from './process.ts';
import { isMcpTool, wireToolName } from './tools.ts';

/**
 * The CLI's own login (claude auth login), copied into a home directory the sandbox can read:
 * ~/.claude/.credentials.json and ~/.claude.json. Local runs use the real home as is.
 */
export function copyClaudeLogin(home: string, from = homedir()): string {
  mkdirSync(join(home, '.claude'), { recursive: true });
  for (const rel of [join('.claude', '.credentials.json'), '.claude.json']) {
    const src = join(from, rel);
    if (existsSync(src)) copyFileSync(src, join(home, rel));
  }
  return home;
}

export class ClaudeCodeAdapter extends BaseAdapter {
  readonly name = 'claude-code';

  constructor(opts: BaseAdapterOptions = {}) { super('claude', opts); }

  async capabilities(): Promise<HarnessCapabilities> {
    return { headless: true, mcp: true, schemaFlag: 'enforced', reportsCost: true, resume: true, attach: false };
  }

  async health() {
    let version: string;
    try {
      version = execFileSync(this.bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).trim();
    } catch (e) {
      return { ok: false, detail: `claude CLI unavailable: ${(e as Error).message.split('\n')[0]}` };
    }
    let out = '';
    try {
      out = execFileSync(this.bin, ['auth', 'status'], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { out = String((e as { stdout?: string }).stdout ?? ''); }   // exits non-zero when signed out
    let status: { loggedIn?: boolean; authMethod?: string } = {};
    try { status = JSON.parse(out) as typeof status; } catch { /* not JSON */ }
    return status.loggedIn
      ? { ok: true, version, detail: `authenticated (${status.authMethod ?? 'login'})` }
      : { ok: false, version, detail: 'not logged in (run claude auth login)' };
  }

  protected prepare(spec: JobSpec, dir: string): PreparedFiles {
    const mcpServers: Record<string, unknown> = {};
    for (const s of spec.mcpServers) {
      mcpServers[s.name] = s.url
        ? { type: 'http', url: s.url, headers: s.headers ?? {} }
        : { type: 'stdio', command: s.command, args: s.args ?? [], env: s.env ?? {} };
    }
    const mcpConfigPath = join(dir, 'mcp.json');
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers }, null, 2));
    const schemaPath = join(dir, 'schema.json');
    writeFileSync(schemaPath, JSON.stringify(spec.resultSchema));
    const extraEnv: Record<string, string> = {};
    if (this.runner.kind === 'docker') extraEnv.HOME = copyClaudeLogin(join(dir, 'claude-home'));
    return { dir, schemaPath, mcpConfigPath, extraEnv, scratch: {} };
  }

  /** Claude Code names MCP tools mcp__<server>__<tool>. */
  allowedToolsArg(spec: JobSpec): string {
    const server = spec.mcpServers[0]?.name ?? 'basset';
    return spec.allowedTools.map((t) => (isMcpTool(t) ? `mcp__${server}__${wireToolName(t)}` : t)).join(',');
  }

  protected invocation(spec: JobSpec, files: PreparedFiles, attempt: Attempt): ProcessSpec {
    const args = ['-p', '--output-format', 'stream-json', '--verbose',
      '--json-schema', JSON.stringify(spec.resultSchema),
      '--strict-mcp-config', '--mcp-config', files.mcpConfigPath!,
      '--allowedTools', this.allowedToolsArg(spec)];
    if (spec.maxSpendUsd > 0) args.push('--max-budget-usd', String(spec.maxSpendUsd));
    if (spec.model) args.push('--model', spec.model);
    let stdin = spec.input;
    if (attempt.repair) {
      if (attempt.repair.sessionId) args.push('--resume', attempt.repair.sessionId);
      stdin = attempt.repair.sessionId ? attempt.repair.message : `${spec.input}\n\n${attempt.repair.message}`;
    }
    return { cmd: this.bin, args, cwd: spec.workdir, env: { ...spec.env, ...files.extraEnv }, stdin };
  }

  protected observe(line: string, state: StreamState): void {
    if (!line.startsWith('{')) return;
    try {
      const e = JSON.parse(line) as { type?: string; total_cost_usd?: number };
      if (typeof e.total_cost_usd === 'number') state.costUsd = e.total_cost_usd;
    } catch { /* partial line */ }
  }

  protected parse(stdout: string[]): ParsedRun {
    let result: Record<string, unknown> | undefined;
    const texts: string[] = [];
    for (const line of stdout) {
      if (!line.startsWith('{')) continue;
      let e: Record<string, unknown>;
      try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (e.type === 'result') result = e;
      if (e.type === 'assistant') {
        const content = (e.message as { content?: { type: string; text?: string }[] } | undefined)?.content ?? [];
        for (const c of content) if (c.type === 'text' && c.text) texts.push(c.text);
      }
    }
    if (!result) return { finalMessage: texts.at(-1) ?? '' };
    const u = (result.usage ?? {}) as Record<string, number | undefined>;
    const denials = (result.permission_denials ?? []) as { tool_name?: string }[];
    return {
      finalMessage: typeof result.result === 'string' ? result.result : texts.at(-1) ?? '',
      structured: result.structured_output ?? undefined,
      sessionId: typeof result.session_id === 'string' ? result.session_id : undefined,
      inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      outputTokens: u.output_tokens,
      costUsd: typeof result.total_cost_usd === 'number' ? result.total_cost_usd : undefined,
      deniedTools: denials.map((d) => d.tool_name ?? '?'),
    };
  }
}
