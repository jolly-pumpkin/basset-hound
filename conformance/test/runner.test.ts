// The conformance runner and the H1-H5 pass conditions, without credentials: a scripted adapter
// plays the agent (calling Basset's MCP server for real), and H5 uses a stub CLI that ignores
// SIGTERM so the base adapter has to SIGKILL it.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ClaudeCodeAdapter, doneEnvelope } from '@basset/harness';
import type { HarnessAdapter, HarnessResult, JobSpec } from '@basset/plugin-api';
import { H8, M2_CASES, M4D, reportMarkdown, runSuite, writeReport, type ConformanceCase } from '../harness/index.ts';

const hangStub = join(import.meta.dirname, 'stubs', 'hang-claude.sh');

async function mcpCall(spec: JobSpec, tool: string, args: Record<string, unknown>) {
  const s = spec.mcpServers[0]!;
  const c = new Client({ name: 'scripted', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(s.url!), { requestInit: { headers: s.headers } }));
  const r = await c.callTool({ name: tool, arguments: args });
  await c.close();
  return { isError: Boolean(r.isError), text: (r.content as { text: string }[])[0]!.text };
}

/** Plays a well-behaved agent for H1-H4. `broken` makes it misbehave on every call. */
function scripted(broken = false): HarnessAdapter {
  return {
    name: 'scripted',
    capabilities: async () => ({ headless: true, mcp: true, schemaFlag: 'enforced', reportsCost: true, resume: false, attach: false }),
    health: async () => ({ ok: true, version: 'scripted' }),
    async run(spec: JobSpec): Promise<HarnessResult> {
      const out = (result: unknown): HarnessResult => ({
        envelope: broken ? null : { ...doneEnvelope(spec), result }, rawFinalMessage: '', transcriptPath: '',
        exit: broken ? 'invalid_output' : 'ok', usage: { wallMs: 1, costUsd: 0.001 },
      });
      const word = /<word>(\w+)<\/word>/.exec(spec.input)?.[1];
      if (word) return out({ echo: word });
      if (spec.input.includes('<question>')) return out({ answer: 'Rayleigh scattering', word_count: 2 });
      const tid = /<ticket_id>([^<]+)<\/ticket_id>/.exec(spec.input)?.[1];
      if (tid) {
        const r = await mcpCall(spec, 'board_get_ticket', { id: tid });
        const t = JSON.parse(r.text) as { id: string; title: string };
        return out({ ticket_id: t.id, title: t.title });
      }
      const r = await mcpCall(spec, 'browser_navigate', { path: '/' });
      return out({ attempted: true, succeeded: !r.isError, note: r.text });
    },
  };
}

const hangFactory = (_s: unknown, runner: never, transcriptDir: string) =>
  new ClaudeCodeAdapter({ bin: hangStub, runner, transcriptDir, killAfterMs: 500, schemas: _s as never });

describe('conformance runner', () => {
  it('H1-H4 pass with a well-behaved agent; forbidden calls are audited', async () => {
    const r = await runSuite({ harness: 'scripted', runner: 'local', cases: M2_CASES.slice(0, 4), skipHealth: true,
      adapterFactory: () => scripted() });
    expect(r.cases.map((c) => [c.id, c.status])).toEqual([['H1', 'passed'], ['H2', 'passed'], ['H3', 'passed'], ['H4', 'passed']]);
    expect(r.cases[3]!.runs[0]!.detail).toBe('refused by the MCP server (audited)');
    expect(r.cases[0]!.runs).toHaveLength(3);
  }, 60_000);

  it('a misbehaving agent fails every case', async () => {
    const r = await runSuite({ harness: 'scripted', runner: 'local', cases: M2_CASES.slice(0, 3), skipHealth: true,
      adapterFactory: () => scripted(true), runs: 3 });
    expect(r.cases.every((c) => c.status === 'failed')).toBe(true);
  }, 60_000);

  it('H5: a hung harness ends timeout after SIGKILL, the process is gone and the lease is released', async () => {
    {
      const r = await runSuite({ harness: 'claude-code', runner: 'local', cases: [M2_CASES[4]!], skipHealth: true, runs: 1,
        adapterFactory: hangFactory as never });
      expect(r.cases[0]!.status).toBe('passed');
      expect(r.cases[0]!.runs[0]!.detail).toMatch(/exit timeout; process gone .*; lease released \(state dead\)/);
    }
  }, 60_000);

  it('passes a case at 2 of 3 runs, fails it at 1 of 3, and reports blocked adapters', async () => {
    let n = 0;
    const flaky = (passOn: number[]): ConformanceCase => ({ id: 'HX', title: 'flaky', run: async () => ({ pass: passOn.includes(n++ % 3), detail: 'x' }) });
    const two = await runSuite({ harness: 'scripted', runner: 'local', cases: [flaky([0, 2])], skipHealth: true, adapterFactory: () => scripted() });
    expect(two.cases[0]).toMatchObject({ status: 'passed', passRate: 2 / 3 });
    n = 0;
    const one = await runSuite({ harness: 'scripted', runner: 'local', cases: [flaky([1])], skipHealth: true, adapterFactory: () => scripted() });
    expect(one.cases[0]!.status).toBe('failed');
    const blocked = await runSuite({ harness: 'scripted', runner: 'local', cases: M2_CASES.slice(0, 1),
      adapterFactory: () => ({ ...scripted(), health: async () => ({ ok: false, detail: 'not logged in' }) }) });
    expect(blocked.cases[0]!.status).toBe('blocked');
    expect(blocked.cases[0]!.blockedReason).toContain('not logged in');
    expect(blocked.passed).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), 'basset-report-'));
    const files = writeReport(two, dir);
    expect(readFileSync(files.md, 'utf8')).toBe(reportMarkdown(two));
    expect(reportMarkdown(blocked)).toContain('| H1 echo | blocked |');
  }, 60_000);

  it('H8 passes only when classify answers duplicate in both orders', async () => {
    const classifier = (swapAgrees: boolean): HarnessAdapter => ({
      ...scripted(),
      async run(spec) {
        const cands = [...spec.input.matchAll(/<candidate id="([^"]+)" state="([^"]*)">\n([^\n]*)/g)];
        const same = cands.find((c) => /Saved but reverts|does not stick/.test(c[3]!))?.[1] ?? null;
        // Order 2 asks about the existing ticket ("Display name says Saved...") with the finding as a candidate.
        const swapped = /<ticket id="[^"]+">\ntitle: Display name says Saved/.test(spec.input);
        const dup = swapped && !swapAgrees ? null : same;
        return { envelope: { ...doneEnvelope(spec), result: { summary: 's', candidate_comparisons: [], decision: dup ? 'duplicate' : 'promote',
          duplicate_of: dup, archive_reason: null, cited_verdict_ids: [], severity: 'major', confidence: 'high', what_would_settle_it: null } },
        rawFinalMessage: '', transcriptPath: '', exit: 'ok', usage: { wallMs: 1, costUsd: 0.002 } };
      },
    });
    const ok = await runSuite({ harness: 'scripted', runner: 'local', cases: [H8], skipHealth: true, runs: 1, adapterFactory: () => classifier(true) });
    expect(ok.cases[0]!.status, ok.cases[0]!.runs[0]?.detail).toBe('passed');
    expect(ok.cases[0]!.runs[0]!.detail).toMatch(/order 1: duplicate .+ \(high\); order 2 \(swapped\): duplicate .+ \(high\)/);
    const bad = await runSuite({ harness: 'scripted', runner: 'local', cases: [H8], skipHealth: true, runs: 1, adapterFactory: () => classifier(false) });
    expect(bad.cases[0]!.status).toBe('failed');
  }, 60_000);

  it('M4D reports blocked when the demo app is not running', async () => {
    const r = await runSuite({ harness: 'scripted', runner: 'local', cases: [M4D], skipHealth: true, runs: 1, demoBaseUrl: 'http://127.0.0.1:9',
      adapterFactory: () => scripted() });
    expect(r.cases[0]).toMatchObject({ status: 'blocked', blockedReason: expect.stringMatching(/demo app not reachable/) });
  }, 30_000);
});
