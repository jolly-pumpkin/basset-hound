// M4 against fixtures/demo-app (runs when BASSET_DEMO_URL is set; the CI `browser` job).
// Three simulated days (design addendum 13): real crawls, probes, replays and classify, with
// FakeHarness standing in for the models. A generic scripted crawler fills and submits forms
// through Basset's MCP server (it files no AI findings), the confirm judge never runs (no AI
// findings), and dedupe answers promote. So this proves the pipeline, not model judgment; the
// real-harness version is a conformance case.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HarnessRegistry } from '@basset/harness';
import { runRepro } from '@basset/browser';
import { defaultRegistry, discover, FrozenClock, writeStorageState, type CoreContext } from '../src/index.ts';
import { runDay, scenarioContext, type DayResult } from '@basset/conformance';
import { silentLog } from './helpers.ts';
import { scriptedModels } from './scripted-models.ts';

const DEMO = process.env.BASSET_DEMO_URL ?? '';

describe.skipIf(!DEMO)('M4 against the demo app: three simulated days', () => {
  let ctx: CoreContext;
  const clock = new FrozenClock('2026-11-30T08:00:00Z');
  const dir = mkdtempSync(join(tmpdir(), 'basset-m4-'));
  const days: DayResult[] = [];
  const registry = defaultRegistry();

  beforeAll(async () => {
    ctx = scenarioContext({ demo: DEMO, dir, harnesses: new HarnessRegistry().register(scriptedModels()), harness: 'scripted', clock,
      log: process.env.M4_LOG ? undefined : silentLog() });
    const { job } = ctx.queue.enqueue({ kind: 'map.explore', createdBy: 'test' });
    await discover(ctx, { job, signal: new AbortController().signal });
  }, 300_000);
  afterAll(async () => { await ctx?.mcp?.close(); ctx?.db.close(); });

  for (const day of [1, 2, 3]) {
    it(`day ${day}: at least 80% of planted UI bugs reach triage, no decoy does`, async () => {
      const r = await runDay(ctx, registry, clock, DEMO, day);
      days.push(r);
      if (process.env.M4_LOG) console.log(JSON.stringify(r));
      expect(r.decoyTickets).toEqual([]);
      expect(r.share, `missed: ${r.missed.join(', ')}`).toBeGreaterThanOrEqual(0.8);
    }, 1_200_000);
  }

  it('days 2 and 3 merge recurring bugs into day 1 tickets by exact fingerprint (no new tickets for them)', () => {
    const exact = ctx.db.repos.audit.list({ limit: 5000 }).filter((a) => a.action === 'classify.merged_exact');
    expect(exact.length).toBeGreaterThanOrEqual(days[1]!.reached.length);
    const tickets = ctx.db.repos.tickets.list();
    const fps = new Set(tickets.map((t) => ctx.db.repos.findings.get(t.primary_finding_id)!.fingerprint));
    expect(fps.size).toBe(tickets.length);
  });

  it('repro scripts of confirmed tickets replay the bug standalone', async () => {
    const replayOnly = new Set(ctx.db.repos.audit.list({ limit: 5000 }).filter((a) => a.action === 'repro.replay_only').map((a) => a.subject));
    const withScript = ctx.db.repos.tickets.list().filter((t) => t.repro_script_uri && !replayOnly.has(t.id));
    expect(withScript.length).toBeGreaterThanOrEqual(5);
    const state = await writeStorageState(ctx);
    for (const t of withScript) {
      const r = await runRepro(t.repro_script_uri!, { baseUrl: DEMO, storageState: state });
      expect(r.status, `${t.title}: ${r.output}`).toBe('present');
    }
  }, 600_000);
});
