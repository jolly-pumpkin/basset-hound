// Base behavior and both adapters, driven by stub CLIs (no credentials, no network).
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { JobSpec } from '@basset/plugin-api';
import { jsonSchemaFor, schemaFor } from '@basset/prompts';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  ClaudeCodeAdapter, CodexAdapter, copyClaudeLogin, defaultSchemas, extractLastJsonObject, INSTRUCTION_FILES, LocalRunner, pidAlive, repairMessage,
  type ProcessRunner,
} from '../src/index.ts';

const root = mkdtempSync(join(tmpdir(), 'basset-harness-'));
const stubs = join(import.meta.dirname, 'stubs');
afterAll(() => { /* tmp dirs are left for inspection on failure */ });

let n = 0;
function spec(over: Partial<JobSpec> = {}, envOver: Record<string, string> = {}): JobSpec & { log: string } {
  n += 1;
  const log = join(root, `log-${n}.jsonl`);
  return {
    jobId: 'J1', runId: `R${n}`, role: 'explore', workdir: join(root, `w${n}`),
    systemPrompt: '<role>label pages</role>', input: '<inputs><job>{}</job></inputs>',
    resultSchema: jsonSchemaFor('explore'),
    mcpServers: [{ name: 'basset', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer TOKEN123' } }],
    allowedTools: ['board.get_ticket', 'Read'], model: null, timeoutMs: 60_000, maxSpendUsd: 1,
    env: { STUB_LOG: log, ...envOver }, log, ...over,
  };
}
const calls = (log: string) => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
const opts = { transcriptDir: join(root, 'transcripts'), killAfterMs: 300 };
const claude = new ClaudeCodeAdapter({ ...opts, bin: join(stubs, 'fake-claude.mjs') });
const codex = new CodexAdapter({ ...opts, bin: join(stubs, 'fake-codex.mjs') });
const never = new AbortController().signal;

describe('result schema resolution', () => {
  it('validates a sub-template (named in the JSON Schema title) with its own schema, else the role schema', () => {
    expect(defaultSchemas('classify', jsonSchemaFor('classify.confirm'))).toBe(schemaFor('classify.confirm'));
    expect(defaultSchemas('classify', jsonSchemaFor('classify'))).toBe(schemaFor('classify'));
    expect(defaultSchemas('classify')).toBe(schemaFor('classify'));
    expect(defaultSchemas('nope')).toBeUndefined();
  });
});

describe('extractLastJsonObject', () => {
  it('finds the last object in prose, ignoring braces in strings and invalid fragments', () => {
    expect(extractLastJsonObject('a {"x":1} b {"y":"}{"} c {not json}')).toEqual({ y: '}{' });
    expect(extractLastJsonObject('nothing here')).toBeNull();
    expect(extractLastJsonObject('{"a":{"b":2}}')).toEqual({ a: { b: 2 } });
  });
});

describe('claude-code adapter (stub CLI)', () => {
  it('writes AGENTS.md, CLAUDE.md and GEMINI.md and passes only the input on stdin', async () => {
    const s = spec({}, { STUB_MODE: 'valid' });
    const r = await claude.run(s, never);
    expect(r.exit).toBe('ok');
    expect(r.envelope).toMatchObject({ outcome: 'done', job_id: 'J1', role: 'explore' });
    for (const f of INSTRUCTION_FILES) expect(readFileSync(join(s.workdir, f), 'utf8')).toBe(s.systemPrompt);
    const [c] = calls(s.log);
    expect(c!.stdin).toBe(s.input);
    expect(c!.cwd).toBe(s.workdir);
  });

  it('passes the verified flags: schema, strict MCP config, allowed tools, budget', async () => {
    const s = spec({ model: 'small-model' }, { STUB_MODE: 'valid' });
    await claude.run(s, never);
    const args = calls(s.log)[0]!.args as string[];
    expect(args.slice(0, 4)).toEqual(['-p', '--output-format', 'stream-json', '--verbose']);
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1]!)).toEqual(s.resultSchema);
    expect(args).toContain('--strict-mcp-config');
    const mcp = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1]!, 'utf8'));
    expect(mcp.mcpServers.basset).toEqual({ type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer TOKEN123' } });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__basset__board_get_ticket,Read');
    expect(args[args.indexOf('--max-budget-usd') + 1]).toBe('1');
    expect(args[args.indexOf('--model') + 1]).toBe('small-model');
  });

  it('records usage and the transcript', async () => {
    const s = spec({}, { STUB_MODE: 'valid' });
    const r = await claude.run(s, never);
    expect(r.usage).toMatchObject({ inputTokens: 12, outputTokens: 5, costUsd: 0.01 });
    expect(existsSync(r.transcriptPath)).toBe(true);
    const t = readFileSync(r.transcriptPath, 'utf8');
    expect(t).toContain('\\"type\\":\\"result\\"');
    expect(t).toContain('"basset":"end"');
  });

  it('repairs once by resuming the session with the design message', async () => {
    const s = spec({}, { STUB_MODE: 'prose_then_valid' });
    const r = await claude.run(s, never);
    expect(r.exit).toBe('ok');
    const c = calls(s.log);
    expect(c).toHaveLength(2);
    const args2 = c[1]!.args as string[];
    expect(args2[args2.indexOf('--resume') + 1]).toBe('S1');
    expect(c[1]!.stdin).toMatch(/^Your last message did not match the schema: .*\. Reply with only the corrected JSON\.$/);
    expect(r.usage.costUsd).toBeCloseTo(0.02);
  });

  it('gives invalid_output after a second failure and logs denied tools', async () => {
    const s = spec({}, { STUB_MODE: 'invalid' });
    const r = await claude.run(s, never);
    expect(r.exit).toBe('invalid_output');
    expect(r.envelope).toBeNull();
    expect(calls(s.log)).toHaveLength(2);
    expect(readFileSync(r.transcriptPath, 'utf8')).toContain('"denied_tools"');
  });

  it('rejects an envelope for another job', async () => {
    const s = spec({}, { STUB_MODE: 'valid', STUB_JOB: 'OTHER' });
    const r = await claude.run(s, never);
    expect(r.exit).toBe('invalid_output');
  });

  it('times out: SIGTERM, then SIGKILL after the grace period, and the process is gone', async () => {
    const s = spec({}, { STUB_MODE: 'hang' });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const r = await claude.run(s, ac.signal);
    expect(r.exit).toBe('timeout');
    const pid = calls(s.log)[0]!.pid as number;
    expect(pidAlive(pid)).toBe(false);
    expect(readFileSync(r.transcriptPath, 'utf8')).toContain('"signal":"SIGKILL"');
  });

  it('stops a run that streams cost above maxSpendUsd', async () => {
    const s = spec({}, { STUB_MODE: 'spend' });
    const r = await claude.run(s, never);
    expect(r.exit).toBe('crashed');
    expect(readFileSync(r.transcriptPath, 'utf8')).toContain('"basset":"spend_cap"');
  });

  it('reports a crash with stderr', async () => {
    const s = spec({}, { STUB_MODE: 'crash' });
    const r = await claude.run(s, never);
    expect(r.exit).toBe('crashed');
    expect(r.rawFinalMessage).toContain('boom');
  });
});

describe('codex adapter (stub CLI)', () => {
  it('uses exec - --json -o --output-schema with a per-run CODEX_HOME holding the MCP config', async () => {
    const s = spec({}, { STUB_MODE: 'valid' });
    const r = await codex.run(s, never);
    expect(r.exit).toBe('ok');
    const [c] = calls(s.log);
    const args = c!.args as string[];
    expect(args.slice(0, 4)).toEqual(['exec', '-', '--sandbox', 'read-only']);
    expect(args).toContain('--json');
    expect(JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1]!, 'utf8'))).toEqual(s.resultSchema);
    expect(c!.stdin).toBe(s.input);
    expect(c!.config).toContain('[mcp_servers.basset]');
    expect(c!.config).toContain('bearer_token_env_var = "BASSET_MCP_TOKEN_0"');
    expect(c!.config).toContain('enabled_tools = ["board_get_ticket"]');
    expect(c!.config).not.toContain('TOKEN123');
    expect(c!.tokenEnv).toBe('TOKEN123');
    expect(r.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
    expect(r.usage.costUsd).toBeUndefined();
  });

  it('uses workspace-write for fix', async () => {
    const s = spec({ role: 'fix', resultSchema: jsonSchemaFor('fix') }, { STUB_MODE: 'valid', STUB_ROLE: 'fix' });
    await codex.run(s, never);
    expect((calls(s.log)[0]!.args as string[]).slice(0, 4)).toEqual(['exec', '-', '--sandbox', 'workspace-write']);
  });

  it('repairs by resuming the thread', async () => {
    const s = spec({}, { STUB_MODE: 'prose_then_valid' });
    const r = await codex.run(s, never);
    expect(r.exit).toBe('ok');
    const c = calls(s.log);
    expect((c[1]!.args as string[]).slice(0, 4)).toEqual(['exec', 'resume', 'T1', '-']);
    expect(c[1]!.stdin).toMatch(/^Your last message did not match the schema: no JSON object found in the final message\. Reply with only the corrected JSON\.$/);
    expect(repairMessage('E')).toBe('Your last message did not match the schema: E. Reply with only the corrected JSON.');
  });
});

describe('CLI logins, not API keys', () => {
  it('codex: the per-run CODEX_HOME gets a copy of the user\'s codex login', async () => {
    const userHome = join(root, 'user-codex');
    mkdirSync(userHome, { recursive: true });
    writeFileSync(join(userHome, 'auth.json'), '{"tokens":"login"}');
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = userHome;
    try {
      const s = spec({}, { STUB_MODE: 'valid' });
      expect((await codex.run(s, never)).exit).toBe('ok');
      expect(readFileSync(join(s.workdir, '.basset', 'codex-home', 'auth.json'), 'utf8')).toBe('{"tokens":"login"}');
    } finally { if (prev === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev; }
  });

  it('claude-code: sandboxed runs get a home holding a copy of the CLI login; local runs keep the real home', async () => {
    const fakeUser = join(root, 'user-home');
    mkdirSync(join(fakeUser, '.claude'), { recursive: true });
    writeFileSync(join(fakeUser, '.claude', '.credentials.json'), '{"claudeAiOauth":{}}');
    writeFileSync(join(fakeUser, '.claude.json'), '{}');
    const home = copyClaudeLogin(join(root, 'copied-home'), fakeUser);
    expect(readFileSync(join(home, '.claude', '.credentials.json'), 'utf8')).toBe('{"claudeAiOauth":{}}');
    expect(existsSync(join(home, '.claude.json'))).toBe(true);

    const local = new LocalRunner();
    const dockerish: ProcessRunner = { kind: 'docker', spawn: (p, cb) => local.spawn(p, cb) };
    const sandboxed = new ClaudeCodeAdapter({ ...opts, bin: join(stubs, 'fake-claude.mjs'), runner: dockerish });
    const s = spec({}, { STUB_MODE: 'valid' });
    expect((await sandboxed.run(s, never)).exit).toBe('ok');
    expect(existsSync(join(s.workdir, '.basset', 'claude-home', '.claude'))).toBe(true);
    const s2 = spec({}, { STUB_MODE: 'valid' });
    await claude.run(s2, never);
    expect(existsSync(join(s2.workdir, '.basset', 'claude-home'))).toBe(false);
  });
});
