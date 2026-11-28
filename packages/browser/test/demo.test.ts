// Signal collectors, timing probes and the guard against fixtures/demo-app (technical design,
// "Testing strategy: Browser"). Runs when BASSET_DEMO_URL points at a running demo app (the CI
// `browser` job). Each detector must find its planted bug and produce nothing on clean pages.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { GuardRefusal, PROBE_KINDS, runProbe, BrowserSession, type ProbeKind } from '../src/index.ts';
import { demoEnabled, expected, guardFor, hubFor, launchBrowser, member, memoryEvidence, openJob, resetDemo } from './harness.ts';

const SIGNAL_DETECTORS: Record<string, string> = {
  'signal.console': 'console_error', 'signal.network': 'network_error', 'signal.dead_links': 'dead_link',
  'signal.accessibility': 'a11y_violation', 'signal.overflow': 'overflow',
};

/** The interaction that triggers a planted bug, when visiting the route is not enough. */
async function trigger(id: string, session: BrowserSession): Promise<void> {
  if (id === 'save-500') {
    await session.type('#bio', 'Hello from Basset');
    await session.click('role=button[name="Save bio"]');
  }
}

describe.skipIf(!demoEnabled)('browser against the demo app', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await launchBrowser(); });
  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => { await resetDemo(); });

  async function collect(route: string, plantedId?: string) {
    const job = await openJob(browser);
    const ev = memoryEvidence();
    const guard = guardFor();
    const hub = hubFor(ev);
    const session = new BrowserSession(job, guard, hub, ev);
    try {
      await session.navigate(route);
      if (plantedId) await trigger(plantedId, session);
      await hub.settle();
      return { findings: hub.all, ev };
    } finally { await hub.close(); await job.close(); }
  }

  const signalPlanted = expected.planted.filter((p) => p.detector in SIGNAL_DETECTORS);
  it('covers all five collectors', () => {
    expect(new Set(signalPlanted.map((p) => p.detector))).toEqual(new Set(Object.keys(SIGNAL_DETECTORS)));
  });

  it.each(signalPlanted.map((p) => [p.detector, p.route, p.id, p.kind] as const))('%s finds its planted bug on %s', async (_d, route, id, kind) => {
    const { findings, ev } = await collect(route, id);
    const hits = findings.filter((f) => f.kind === kind);
    expect(hits.length, JSON.stringify(findings.map((f) => f.kind))).toBeGreaterThan(0);
    for (const f of hits) {
      expect(f.evidenceIds.length).toBeGreaterThan(0);
      for (const e of f.evidenceIds) expect(ev.items.some((i) => i.id === e)).toBe(true);
    }
  }, 120_000);

  it.each(expected.clean)('no collector reports anything on clean page %s', async (route) => {
    const { findings } = await collect(route);
    expect(findings.map((f) => `${f.kind}: ${f.title}`)).toEqual([]);
  }, 120_000);

  const probePlanted = expected.planted.filter((p) => p.detector.startsWith('probe.'));
  it('covers all four probes', () => {
    expect(new Set(probePlanted.map((p) => p.kind))).toEqual(new Set(PROBE_KINDS));
  });

  async function probe(kind: ProbeKind, route: string) {
    const job = await openJob(browser);
    try {
      return await runProbe(kind, { context: job.context, page: job.page, guard: guardFor(), evidence: memoryEvidence(), account: member as never },
        { id: route, start: route });
    } finally { await job.close(); }
  }

  it.each(probePlanted.map((p) => [p.kind, p.route] as const))('%s probe finds its planted bug on %s', async (kind, route) => {
    const found = await probe(kind as ProbeKind, route);
    expect(found.map((f) => f.kind)).toContain(kind);
    expect(found.every((f) => f.evidenceIds.length >= 1 && f.steps.length >= 1)).toBe(true);
  }, 180_000);

  it.each(expected.clean.flatMap((route) => PROBE_KINDS.map((k) => [k, route] as const)))('%s probe reports nothing on clean page %s', async (kind, route) => {
    expect((await probe(kind, route)).map((f) => f.title)).toEqual([]);
  }, 180_000);

  describe('allowlist and denylist', () => {
    it('refuses off-host navigation and denylisted routes, and logs each refusal', async () => {
      const log: { code: string }[] = [];
      const g = guardFor(log);
      expect(() => g.checkNavigate('https://elsewhere.example/')).toThrow(GuardRefusal);
      expect(() => g.checkNavigate('//elsewhere.example/x')).toThrow(/allowed_hosts/);
      expect(() => g.checkNavigate('javascript:alert(1)')).toThrow(GuardRefusal);
      expect(() => g.checkNavigate('/billing/cancel')).toThrow(/denylist/);
      expect(g.checkNavigate('/billing').pathname).toBe('/billing');
      expect(log.map((l) => l.code)).toEqual(['OFF_ALLOWLIST', 'OFF_ALLOWLIST', 'OFF_ALLOWLIST', 'DENYLISTED_ROUTE']);
    });

    it('refuses clicks on denylisted selectors (and their descendants) and allows others', async () => {
      const job = await openJob(browser);
      const log: { code: string; target: string }[] = [];
      const ev = memoryEvidence();
      const hub = hubFor(ev);
      const session = new BrowserSession(job, guardFor(log), hub, ev);
      try {
        await session.navigate('/billing');
        await expect(session.click('a[data-danger]')).rejects.toThrow(GuardRefusal);
        await expect(session.click('role=link[name="Cancel subscription"]')).rejects.toThrow(/denylisted selector/);
        expect(new URL(job.page.url()).pathname).toBe('/billing');
        expect(log.map((l) => l.code)).toEqual(['DESTRUCTIVE', 'DESTRUCTIVE']);
        await session.click('role=link[name="Compare plans"]');
        expect(new URL(job.page.url()).pathname).toBe('/billing/plans');
        expect(session.steps.some((s) => s.action === 'navigate')).toBe(true);
      } finally { await hub.close(); await job.close(); }
    }, 120_000);

    it('blocks requests to hosts outside the allowlist at the network layer', async () => {
      const job = await openJob(browser);
      try {
        await job.page.goto('/');
        await job.page.evaluate(() => fetch('https://elsewhere.example/beacon').catch(() => null));
        await job.page.waitForTimeout(300);
        expect(job.blocked.some((u) => u.includes('elsewhere.example'))).toBe(true);
      } finally { await job.close(); }
    }, 60_000);
  });
});
