// The opencode and gemini adapters against stub CLIs that print the installed CLIs' output shapes
// (opencode 1.19.6 JSON events; Gemini CLI 0.71.1 JSON output): per-run config with only the role's
// MCP tools and the token in an env var, the CLI's own login copied in, no API keys, one repair
// that resumes the session, the spend cap from opencode's streamed cost, and denied tools logged.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobSpec } from '@basset/plugin-api';
import { jsonSchemaFor } from '@basset/prompts';
import { approvalModeFor, egressFor, GeminiAdapter, OpencodeAdapter } from '../src/index.ts';

const STUBS = join(import.meta.dirname, 'stubs');
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

function spec(role: JobSpec['role'] = 'classify', env: Record<string, string> = {}): JobSpec {
  return { jobId: 'J1', runId: `R${Math.random().toString(36).slice(2)}`, role, workdir: mkdtempSync(join(tmpdir(), 'basset-oc-')),
    systemPrompt: '<role>x</role>', input: '<inputs>do it</inputs>', resultSchema: jsonSchemaFor('explore'),
    mcpServers: [{ name: 'basset', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer role-token' } }],
    allowedTools: ['board.get_ticket', 'board.candidates'], model: null, timeoutMs: 20_000, maxSpendUsd: 1,
    env: { STUB_ROLE: 'explore', STUB_JOB: 'J1', ...env } };
}
const logOf = (p: string) => readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);

describe('opencode adapter', () => {
  it('runs `opencode run --format json`, with a per-run config holding only the role\'s tools, and the login copied in', async () => {
    const data = mkdtempSync(join(tmpdir(), 'basset-ocdata-'));
    mkdirSync(join(data, 'opencode'), { recursive: true });
    writeFileSync(join(data, 'opencode', 'auth.json'), '{"anthropic":{"type":"oauth"}}');
    process.env.XDG_DATA_HOME = data;
    const log = join(mkdtempSync(join(tmpdir(), 'basset-oclog-')), 'l');
    const s = spec('classify', { STUB_LOG: log });
    const r = await new OpencodeAdapter({ bin: join(STUBS, 'fake-opencode.mjs') }).run(s, new AbortController().signal);
    expect(r.exit).toBe('ok');
    expect(r.usage).toMatchObject({ inputTokens: 7, outputTokens: 3, costUsd: 0.01 });
    const [call] = logOf(log);
    expect(call!.args).toEqual(['run', '--format', 'json', '<inputs>do it</inputs>']);
    const cfg = JSON.parse(call!.config);
    expect(cfg.mcp.basset).toMatchObject({ type: 'remote', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: expect.stringMatching(/^\{env:BASSET_MCP_HEADER_0_AUTHORIZATION\}$/) } });
    expect(call!.config).not.toContain('role-token');
    expect(cfg.permission).toMatchObject({ edit: 'deny', bash: 'deny', webfetch: 'deny', 'basset_*': 'deny', basset_board_get_ticket: 'allow', basset_board_candidates: 'allow' });
    expect(call!.env).toMatchObject({ OPENCODE_DISABLE_PROJECT_CONFIG: '1', BASSET_MCP_HEADER_0_AUTHORIZATION: 'Bearer role-token' });
    expect(readFileSync(join(call!.env.XDG_DATA_HOME, 'opencode', 'auth.json'), 'utf8')).toContain('oauth');
    expect(readFileSync(r.transcriptPath, 'utf8')).toMatch(/denied_tools.*basset_repo_repro/);
  });

  it('repairs once by resuming the session (-s), and the streamed cost enforces the spend cap', async () => {
    const r = await new OpencodeAdapter({ bin: join(STUBS, 'fake-opencode.mjs') }).run(spec('classify', { STUB_MODE: 'prose_then_valid' }), new AbortController().signal);
    expect(r.exit).toBe('ok');
    const fix = await new OpencodeAdapter({ bin: join(STUBS, 'fake-opencode.mjs') }).run(spec('fix', { STUB_MODE: 'spend' }), new AbortController().signal);
    expect(fix.exit).toBe('crashed');
    const bad = await new OpencodeAdapter({ bin: join(STUBS, 'fake-opencode.mjs') }).run(spec('classify', { STUB_MODE: 'invalid' }), new AbortController().signal);
    expect(bad.exit).toBe('invalid_output');
    expect((await new OpencodeAdapter().capabilities())).toMatchObject({ schemaFlag: 'none', reportsCost: true, headless: true });
  });
});

describe('gemini adapter', () => {
  it('runs headless with the input on stdin, a per-run settings file limited to the role\'s tools, and the Google login copied in', async () => {
    const home = mkdtempSync(join(tmpdir(), 'basset-gmhome-'));
    mkdirSync(join(home, '.gemini'));
    writeFileSync(join(home, '.gemini', 'oauth_creds.json'), '{"refresh_token":"r"}');
    writeFileSync(join(home, '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
    process.env.GEMINI_CLI_HOME = home;
    const log = join(mkdtempSync(join(tmpdir(), 'basset-gmlog-')), 'l');
    const s = spec('classify', { STUB_LOG: log });
    const r = await new GeminiAdapter({ bin: join(STUBS, 'fake-gemini.mjs') }).run(s, new AbortController().signal);
    expect(r.exit).toBe('ok');
    expect(r.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
    const [call] = logOf(log);
    expect(call!.args).toEqual(['--output-format', 'json', '--skip-trust', '--approval-mode', 'default', '--allowed-mcp-server-names', 'basset', '-p', '']);
    expect(call!.stdin).toBe('<inputs>do it</inputs>');
    const settings = JSON.parse(call!.settings);
    expect(settings).toMatchObject({ security: { auth: { selectedType: 'oauth-personal' } }, telemetry: { enabled: false },
      mcpServers: { basset: { httpUrl: 'http://127.0.0.1:9/mcp', trust: true, includeTools: ['board_get_ticket', 'board_candidates'],
        headers: { Authorization: '${BASSET_MCP_HEADER_0_AUTHORIZATION}' } } } });
    expect(call!.settings).not.toContain('role-token');
    expect(readFileSync(join(call!.env.GEMINI_CLI_HOME, '.gemini', 'oauth_creds.json'), 'utf8')).toContain('refresh_token');
    expect(readFileSync(r.transcriptPath, 'utf8')).toMatch(/denied_tools.*board_candidates/);
    expect(await new GeminiAdapter({ bin: join(STUBS, 'fake-gemini.mjs') }).health()).toMatchObject({ ok: true, detail: 'signed in (oauth-personal)' });
  });

  it('repairs once with --resume latest; write roles use yolo inside their sandbox, the rest the default mode', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'basset-gmlog-')), 'l');
    const r = await new GeminiAdapter({ bin: join(STUBS, 'fake-gemini.mjs') }).run(spec('classify', { STUB_MODE: 'prose_then_valid', STUB_LOG: log }), new AbortController().signal);
    expect(r.exit).toBe('ok');
    const calls = logOf(log);
    expect(calls[1]!.args).toContain('--resume');
    expect(calls[1]!.stdin).toMatch(/did not match the schema/);
    expect(approvalModeFor('fix')).toBe('yolo');
    expect(approvalModeFor('crawl_ui')).toBe('default');
    process.env.GEMINI_CLI_HOME = mkdtempSync(join(tmpdir(), 'basset-gmnone-'));
    expect((await new GeminiAdapter({ bin: join(STUBS, 'fake-gemini.mjs') }).health()).ok).toBe(false);
  });

  it('sandbox egress names each new harness\'s hosts', () => {
    expect(egressFor('crawl_ui', { harness: 'gemini', mcpHost: 'h:1' }).hosts).toContain('cloudcode-pa.googleapis.com:443');
    expect(egressFor('classify', { harness: 'opencode', mcpHost: 'h:1' }).hosts).toContain('opencode.ai:443');
  });
});
