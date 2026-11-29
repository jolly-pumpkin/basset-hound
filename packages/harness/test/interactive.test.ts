// The interactive adapter (debug only): a stub CLI in a real tmux session gets the task, writes its
// JSON to the sentinel file, is repaired once in the same session, times out cleanly, and the
// adapter refuses the docker runner. Skipped where tmux is not installed.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { JobSpec } from '@basset/plugin-api';
import { jsonSchemaFor } from '@basset/prompts';
import { createAdapter, InteractiveAdapter, sessionName } from '../src/index.ts';

const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true; } catch { return false; } })();
const STUB = join(import.meta.dirname, 'stubs', 'fake-interactive.mjs');

function spec(jobId: string, timeoutMs = 20_000): JobSpec {
  const workdir = mkdtempSync(join(tmpdir(), 'basset-interactive-'));
  return { jobId, runId: `R${jobId}`, role: 'explore', workdir, systemPrompt: '<role>label pages</role>', input: '<inputs>x</inputs>',
    resultSchema: jsonSchemaFor('explore'), mcpServers: [], allowedTools: [], model: null, timeoutMs, maxSpendUsd: 0,
    env: { STUB_JOB: jobId, STUB_ROLE: 'explore', STUB_ENV_PROBE: 'role-env' } };
}

const adapter = (mode: string, log?: string) => new InteractiveAdapter({ inner: 'custom', startDelayMs: 300, pollMs: 100,
  command: ['env', `STUB_MODE=${mode}`, ...(log ? [`STUB_LOG=${log}`] : []), 'node', STUB] });

describe.skipIf(!hasTmux)('interactive adapter', () => {
  it('starts the CLI in tmux, sends the task, reads the sentinel JSON, and closes the session', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'basset-ilog-')), 'log.jsonl');
    const s = spec(`J${Date.now()}a`);
    const r = await adapter('valid', log).run(s, new AbortController().signal);
    expect(r.exit).toBe('ok');
    expect(r.envelope).toMatchObject({ outcome: 'done', job_id: s.jobId });
    const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { line: string; cwd: string; env: string });
    expect(lines[0]!.line).toMatch(/Read the task in .*prompt\.md/);
    expect(lines[0]!.cwd).toBe(s.workdir);
    expect(lines[0]!.env).toBe('role-env');
    expect(readFileSync(join(s.workdir, 'AGENTS.md'), 'utf8')).toBe('<role>label pages</role>');
    expect(() => execFileSync('tmux', ['has-session', '-t', sessionName(s.jobId)], { stdio: 'ignore' })).toThrow();
  }, 30_000);

  it('repairs once in the same session, then gives up', async () => {
    const r = await adapter('repair').run(spec(`J${Date.now()}b`), new AbortController().signal);
    expect(r.exit).toBe('ok');
    const bad = new InteractiveAdapter({ inner: 'custom', startDelayMs: 300, pollMs: 100,
      command: ['sh', '-c', 'while read l; do f=$(echo "$l" | sed -n "s/.*to the file \\([^ ]*\\)\\.$/\\1/p"); [ -n "$f" ] && echo "{\\"x\\":1}" > "$f"; done'] });
    expect((await bad.run(spec(`J${Date.now()}c`), new AbortController().signal)).exit).toBe('invalid_output');
  }, 30_000);

  it('times out cleanly', async () => {
    const r = await adapter('silent').run(spec(`J${Date.now()}d`, 2000), new AbortController().signal);
    expect(r.exit).toBe('timeout');
  }, 30_000);

  it('is debug only: refuses the docker runner; attach needs a live session', async () => {
    const docker = { kind: 'docker' as const, spawn: () => { throw new Error('unused'); } };
    await expect(new InteractiveAdapter({ runner: docker }).run(spec('Jx'), new AbortController().signal)).rejects.toThrow(/debug only/);
    await expect(createAdapter('interactive').attach!('no-such-job')).rejects.toThrow(/no interactive session/);
    expect((await createAdapter('interactive').capabilities())).toMatchObject({ headless: false, attach: true, schemaFlag: 'none' });
  });
});
