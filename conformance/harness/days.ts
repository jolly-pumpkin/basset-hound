// The M4 "three days on the demo app" scenario (design addendum 13), shared by the every-PR test
// (model stand-ins: packages/core/test/m4.demo.test.ts) and the real-harness conformance case M4D.
// One simulated day: the clock moves to the day, the demo's store is reset, crawl.ui runs once per
// crawlable route (stale first, which is what runs_per_day sized to the route count does), then
// probe.timing on the pinned flows; tick classifies what they found.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessRegistry } from '@basset/harness';
import {
  candidateRoutes, createContext, FrozenClock, parseConfig, tick, type CoreContext, type JobRegistry,
} from '@basset/core';
import { parse } from 'yaml';

const demoDir = join(import.meta.dirname, '..', '..', 'fixtures', 'demo-app');
const product = join(demoDir, 'product-context');

interface Expected {
  planted: { id: string; surface: string; route: string; fingerprint: string | null }[];
  decoys: { id: string; route: string }[];
}
export function readExpected(): Expected { return parse(readFileSync(join(demoDir, 'expected.yaml'), 'utf8')) as Expected; }

export const PINNED_FLOWS = [
  { id: 'invite-teammate', task: 'Invite a teammate', start: '/team' },
  { id: 'time-zone', task: 'Change the time zone', start: '/settings/timezone' },
  { id: 'support', task: 'Contact support', start: '/support' },
  { id: 'address', task: 'Change the billing address', start: '/settings/address' },
];

const NO_CLOCK_JOBS = Object.fromEntries(['crawl.ui', 'crawl.notify', 'probe.timing', 'map.explore', 'sync', 'guard', 'digest', 'housekeeping']
  .map((k) => [k, null]));

export function scenarioContext(o: { demo: string; dir: string; harnesses?: HarnessRegistry; harness: string; clock: FrozenClock;
  log?: CoreContext['log']; runner?: 'local' | 'docker' }): CoreContext {
  const config = parseConfig({
    version: 1, name: 'm4-days', db: join(o.dir, 'basset.db'),
    target: {
      base_url: o.demo, allowed_hosts: [new URL(o.demo).host],
      auth: { plugin: 'auth-form-login', options: { login_path: '/login' } },
      accounts: [{ id: 'member', role: 'member', username: 'member@sink.test', password: '${P}', email: 'member@sink.test' }],
      denylist: { selectors: ['[data-danger]'], routes: ['/billing/cancel'] },
      expected_status: { '/logout': [401, 302] },
    },
    discovery: { seeds: ['/', '/settings'], explore: { max_depth: 2, max_pages: 40 }, pinned_flows: PINNED_FLOWS },
    crawl: { replays: 3, triage_min_label: 'confirmed' },
    harness: { default: o.harness },
    schedule: NO_CLOCK_JOBS,
    evidence: { plugin: 'evidence-local', options: { dir: join(o.dir, 'evidence') } },
    product_context: { what_good_looks_like: join(product, 'what_good_looks_like.md'), known_quirks: join(product, 'known_quirks.md'),
      needs_design_call: join(product, 'needs_design_call.md') },
  }, { P: 'demo-member' }).config;
  return createContext(config, { runner: o.runner ?? 'local', log: o.log, harnesses: o.harnesses, clock: o.clock, baseDir: o.dir });
}

export interface DayResult {
  day: number;
  reached: string[];
  missed: string[];
  share: number;
  decoyTickets: { decoy: string; finding: string; ticket: string }[];
}

/** Runs one simulated day and measures it against expected.yaml. */
export async function runDay(ctx: CoreContext, registry: JobRegistry, clock: FrozenClock, demo: string, day: number): Promise<DayResult> {
  clock.set(new Date(Date.UTC(2026, 10, 30 + day, 9, 0, 0)));
  await fetch(new URL('/api/test/outbox', demo), { method: 'DELETE' });
  const n = candidateRoutes(ctx, 'app').length;
  for (let i = 0; i < n; i++) {
    ctx.queue.enqueue({ kind: 'crawl.ui', subject: 'app', dedupeKey: `crawl.ui:app:d${day}:${i}`, params: { seed: day * 1000 + i }, createdBy: 'test' });
    clock.advance(60_000);
    await tick(ctx, registry);
  }
  ctx.queue.enqueue({ kind: 'probe.timing', dedupeKey: `probe.timing:d${day}`, createdBy: 'test' });
  await tick(ctx, registry);
  return measure(ctx, day);
}

export function measure(ctx: CoreContext, day: number): DayResult {
  const expected = readExpected();
  const planted = expected.planted.filter((p) => p.surface === 'ui');
  const plantedFps = new Set(planted.map((p) => p.fingerprint));
  // Findings carry wall-clock timestamps; the day's findings are those of the day's jobs.
  const dayJobs = new Set(ctx.db.all<{ id: string }>("SELECT id FROM jobs WHERE dedupe_key LIKE :k", { k: `%:d${day}%` }).map((r) => r.id));
  const findings = ctx.db.all<{ id: string; fingerprint: string | null; ticket_id: string | null; route: string | null; job_id: string }>(
    `SELECT f.id, f.fingerprint, f.ticket_id, r.path_template AS route, runs.job_id FROM findings f
     JOIN runs ON runs.id = f.run_id LEFT JOIN routes r ON r.id = f.route_id`).filter((f) => dayJobs.has(f.job_id));
  const inTriage = (t: string | null) => !!t && ctx.db.repos.tickets.get(t)?.state === 'triage';
  const reached = planted.filter((p) => findings.some((f) => f.fingerprint === p.fingerprint && inTriage(f.ticket_id))).map((p) => p.id);
  const missed = planted.map((p) => p.id).filter((id) => !reached.includes(id));
  const decoyTickets = expected.decoys.flatMap((d) => findings
    .filter((f) => f.route === d.route && f.ticket_id && !plantedFps.has(f.fingerprint))
    .map((f) => ({ decoy: d.id, finding: f.id, ticket: f.ticket_id! })));
  return { day, reached, missed, share: reached.length / planted.length, decoyTickets };
}
