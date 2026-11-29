// gemini adapter. Flags verified against Gemini CLI 0.71.1 (`gemini --help`, `gemini mcp list`, and
// headless runs without a login; docs/harness.md):
//   gemini -p "<input>" --output-format json --skip-trust --approval-mode <mode>
//          --allowed-mcp-server-names basset [-m model] [--resume latest]
// The JSON output is {session_id, response, stats, error}: the final message is `response`. No schema
// flag: the prompt carries the <output> block and the core validates. MCP comes from a per-run
// settings file under GEMINI_CLI_HOME (`mcpServers`, with `includeTools` limited to the role's
// tools and the token in an env var, expanded by the CLI), and the CLI's own Google login
// (~/.gemini/oauth_creds.json and the selected auth type) is copied there. --skip-trust trusts the
// workdir for this run only: Gemini CLI disables every MCP server in an untrusted folder.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HarnessCapabilities, JobSpec } from '@basset/plugin-api';
import { BaseAdapter, type Attempt, type BaseAdapterOptions, type ParsedRun, type PreparedFiles, type StreamState } from './base.ts';
import type { ProcessSpec } from './process.ts';
import { isMcpTool, wireToolName } from './tools.ts';

/** fix and revise edit and run tests inside their sandbox; every other role only reads (and calls MCP tools). */
const WRITE_ROLES = new Set(['fix', 'revise']);
/** The most restrictive approval mode that still runs headless for each kind of role. */
export const approvalModeFor = (role: string) => (WRITE_ROLES.has(role) ? 'yolo' : 'default');

export function userGeminiDir(): string {
  return join(process.env.GEMINI_CLI_HOME || homedir(), '.gemini');
}

const LOGIN_FILES = ['oauth_creds.json', 'google_accounts.json'];

export class GeminiAdapter extends BaseAdapter {
  readonly name = 'gemini';

  constructor(opts: BaseAdapterOptions = {}) { super('gemini', opts); }

  async capabilities(): Promise<HarnessCapabilities> {
    return { headless: true, mcp: true, schemaFlag: 'none', reportsCost: false, resume: true, attach: false };
  }

  async health() {
    let version: string;
    try {
      version = execFileSync(this.bin, ['--version'], { encoding: 'utf8', timeout: 30_000 }).trim();
    } catch (e) {
      return { ok: false, detail: `gemini CLI unavailable: ${(e as Error).message.split('\n')[0]}` };
    }
    // Gemini CLI has no auth status command: a cached Google login (oauth_creds.json) and a selected
    // login-based auth type in settings mean it can run without an API key.
    const dir = userGeminiDir();
    const creds = existsSync(join(dir, 'oauth_creds.json'));
    let type: string | null = null;
    try { type = (JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { security?: { auth?: { selectedType?: string } } }).security?.auth?.selectedType ?? null; } catch { /* no settings */ }
    if (creds && type && type !== 'gemini-api-key' && type !== 'vertex-ai') return { ok: true, version, detail: `signed in (${type})` };
    return { ok: false, version, detail: creds ? `signed in, but the selected auth type is ${type ?? 'not set'} (choose "Login with Google" in gemini)` : 'not signed in (run gemini and choose "Login with Google")' };
  }

  protected prepare(spec: JobSpec, dir: string): PreparedFiles {
    const home = join(dir, 'gemini-home');
    const g = join(home, '.gemini');
    mkdirSync(g, { recursive: true });
    for (const f of LOGIN_FILES) if (existsSync(join(userGeminiDir(), f))) copyFileSync(join(userGeminiDir(), f), join(g, f));
    let auth: unknown = undefined;
    try { auth = (JSON.parse(readFileSync(join(userGeminiDir(), 'settings.json'), 'utf8')) as { security?: { auth?: unknown } }).security?.auth; } catch { /* none */ }
    const extraEnv: Record<string, string> = { GEMINI_CLI_HOME: home };
    const mcpServers: Record<string, unknown> = {};
    const tools = spec.allowedTools.filter(isMcpTool).map(wireToolName);
    spec.mcpServers.forEach((s, i) => {
      if (s.url) {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(s.headers ?? {})) {
          const envName = `BASSET_MCP_HEADER_${i}_${k.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;
          extraEnv[envName] = v;
          headers[k] = `\${${envName}}`;
        }
        mcpServers[s.name] = { httpUrl: s.url, headers, trust: true, includeTools: tools };
      } else if (s.command) {
        mcpServers[s.name] = { command: s.command, args: s.args ?? [], env: s.env ?? {}, trust: true, includeTools: tools };
      }
    });
    writeFileSync(join(g, 'settings.json'), JSON.stringify({
      ...(auth ? { security: { auth } } : {}), mcpServers,
      telemetry: { enabled: false }, privacy: { usageStatisticsEnabled: false }, general: { disableAutoUpdate: true },
    }, null, 2));
    const schemaPath = join(dir, 'schema.json');
    writeFileSync(schemaPath, JSON.stringify(spec.resultSchema));
    return { dir, schemaPath, mcpConfigPath: join(g, 'settings.json'), extraEnv, scratch: {} };
  }

  protected invocation(spec: JobSpec, files: PreparedFiles, attempt: Attempt): ProcessSpec {
    const args = ['--output-format', 'json', '--skip-trust', '--approval-mode', approvalModeFor(spec.role),
      '--allowed-mcp-server-names', ...(spec.mcpServers.length ? spec.mcpServers.map((s) => s.name) : ['none'])];
    if (spec.model) args.push('-m', spec.model);
    let prompt = spec.input;
    // The repair resumes this run's session (its own GEMINI_CLI_HOME holds only this run's sessions).
    if (attempt.repair?.sessionId) { args.push('--resume', 'latest'); prompt = attempt.repair.message; }
    else if (attempt.repair) prompt = `${spec.input}\n\n${attempt.repair.message}`;
    // -p is appended to stdin; the whole input goes on stdin and -p carries nothing extra.
    args.push('-p', '');
    return { cmd: this.bin, args, cwd: spec.workdir, env: { ...spec.env, ...files.extraEnv }, stdin: prompt };
  }

  protected observe(_line: string, _state: StreamState): void { /* gemini reports tokens, not cost */ }

  protected parse(stdout: string[], _files: PreparedFiles): ParsedRun {
    const text = stdout.join('\n');
    const start = text.indexOf('{');
    let out: { session_id?: string; response?: string; stats?: { models?: Record<string, { tokens?: { prompt?: number; input?: number; candidates?: number } }>; tools?: { byName?: Record<string, { decisions?: { reject?: number } }> } } } = {};
    try { out = JSON.parse(start >= 0 ? text.slice(start) : '{}') as typeof out; } catch { /* not JSON */ }
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    for (const m of Object.values(out.stats?.models ?? {})) {
      inputTokens = (inputTokens ?? 0) + (m.tokens?.input ?? m.tokens?.prompt ?? 0);
      outputTokens = (outputTokens ?? 0) + (m.tokens?.candidates ?? 0);
    }
    const denied = Object.entries(out.stats?.tools?.byName ?? {}).filter(([, v]) => (v.decisions?.reject ?? 0) > 0).map(([k]) => k);
    return { finalMessage: out.response ?? '', sessionId: out.session_id, inputTokens, outputTokens, deniedTools: denied };
  }
}
