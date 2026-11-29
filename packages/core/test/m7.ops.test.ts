// M7 operations: spend caps pause all work (guard and the worker) and guard lifts only its own
// pause the next day; stuck tickets are alerted once; digest posts the daily summary and the weekly
// flaky digest through the notifier; housekeeping purges old evidence and keeps 7 dated backups;
// recheck replays a merged ticket's repro once its merge SHA is deployed and opens a NEW linked
// ticket when the bug is still there (merged stays terminal).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobSpec } from '@basset/plugin-api';
import { applyBioFix } from '@basset/conformance/fixer-repo';
import {
  backup, buildDigest, checkSpend, deployedIncludes, digestHandler, FrozenClock, housekeepingHandler, JobRegistry, localDay, runCodeHostSync, runGuard,
  setRecheckOptions, spendToday, stuckTickets, syncHandler, tick, recheckHandler, WorkerPool, type CoreContext, type JobContext, type JobHandler,
} from '../src/index.ts';
import { bench, branchFor, done, drain, fixResult, prOf, readyTicket, ticketOf, type Bench } from './m6-helpers.ts';
import { classifyActor, seedFinding, testContext } from './helpers.ts';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); setRecheckOptions({}); });

function ctx(over: Record<string, unknown> = {}, clock?: FrozenClock) {
  const c = testContext(over);
  cleanups.push(c.cleanup);
  return clock ? { ...c, clock } : c;
}

function jc(c: CoreContext, kind: string): JobContext {
  const { job } = c.queue.enqueue({ kind, dedupeKey: `${kind}:${Math.random()}`, createdBy: 'test' });
  return { ...c, job, params: {}, actor: `job:${job.id}`, signal: new AbortController().signal };
}

function spend(c: CoreContext, usd: number, at: string) {
  const { job } = c.queue.enqueue({ kind: 'crawl.ui', dedupeKey: `s:${Math.random()}`, createdBy: 't' });
  const id = c.db.repos.runs.start({ jobId: job.id, role: 'crawl_ui' });
  c.db.run('UPDATE runs SET cost_usd = :usd, started_at = :at WHERE id = :id', { id, usd, at });
}

describe('spend caps', () => {
  it('counts the local day in schedule.tz', () => {
    const c = ctx({ schedule: { tz: 'America/New_York' } });
    spend(c, 3, '2026-11-30T04:30:00Z');    // 23:30 the day before in New York
    spend(c, 2, '2026-11-30T06:00:00Z');    // 01:00 in New York
    expect(localDay(new Date('2026-11-30T06:00:00Z'), 'America/New_York')).toBe('2026-11-30');
    expect(spendToday(c.db, 'America/New_York', new Date('2026-11-30T12:00:00Z'))).toBe(2);
  });

  it('guard pauses all work when daily_spend_usd is hit; only guard still runs; it lifts its own pause the next day', () => {
    const clock = new FrozenClock('2026-11-30T12:00:00Z');
    const c = ctx({ limits: { daily_spend_usd: 5 } }, clock);
    spend(c, 4.5, '2026-11-30T09:00:00Z');
    expect(runGuard(c).spend).toMatchObject({ paused: false });
    spend(c, 0.6, '2026-11-30T11:00:00Z');
    expect(runGuard(c).spend).toMatchObject({ paused: true, cap: 5 });
    expect(c.controls.blocked('crawl.ui')).toMatch(/daily spend cap/);
    expect(c.controls.blocked('fix')).toMatch(/daily spend cap/);
    expect(c.controls.blocked('guard')).toBeNull();
    expect(c.db.repos.audit.list().some((a) => a.action === 'guard.spend_pause')).toBe(true);
    clock.set('2026-12-01T00:30:00Z');
    expect(runGuard(c).spend).toMatchObject({ lifted: true, paused: false });
    expect(c.controls.blocked('crawl.ui')).toBeNull();
    // A person's own pause-all is never lifted by guard.
    c.controls.pause(undefined, 'human:alice');
    clock.set('2026-12-02T00:30:00Z');
    expect(runGuard(c).spend.lifted).toBe(false);
    expect(c.controls.blocked('crawl.ui')).toBe('all work is paused');
  });

  it('the worker stops work between guard ticks once a job pushes spend over the cap', async () => {
    const clock = new FrozenClock(new Date().toISOString());
    const c = ctx({ limits: { daily_spend_usd: 1 } }, clock);
    const ran: string[] = [];
    const costly: JobHandler = { kind: 'echo', implemented: true, async handle(job, jcx) {
      ran.push(job.id);
      const id = jcx.db.repos.runs.start({ jobId: job.id, role: 'crawl_ui' });
      jcx.db.repos.runs.finish(id, { outcome: 'done', cost_usd: 0.8 });
      return { outcome: 'done' };
    } };
    const reg = new JobRegistry().register(costly);
    for (let i = 0; i < 4; i++) c.queue.enqueue({ kind: 'echo', dedupeKey: `e${i}`, createdBy: 't' });
    await new WorkerPool(c, reg, { pollMs: 10, kinds: ['echo'] }).run({ stopWhenIdle: true });
    expect(ran).toHaveLength(2);                                      // 0.8, then 1.6 >= 1: paused
    expect(c.controls.pauseState()).toMatchObject({ all: true });
    expect(c.db.repos.jobs.list({ kind: 'echo', state: 'queued' })).toHaveLength(2);
    expect(checkSpend(c).usd).toBeCloseTo(1.6);
  });
});

describe('stuck tickets', () => {
  it('a ticket in fixing or verifying with no job working on it is alerted once', () => {
    const c = ctx();
    const actor = classifyActor(c);
    const t = c.board.create({ title: 'x', surface: 'ui', primaryFindingId: seedFinding(c) }, actor);
    c.board.transition(t.id, 'triage', actor);
    c.board.decide(t.id, 'approve', { actor: 'human:a', reason: 'r', source: 'cli' });
    const { job } = c.queue.enqueue({ kind: 'fix', subject: t.id, dedupeKey: `fix:${t.id}`, createdBy: 't' });
    c.board.transition(t.id, 'fixing', `job:${job.id}`);
    expect(stuckTickets(c)).toEqual([]);                              // the fix job is queued
    c.db.run("UPDATE jobs SET state = 'dead' WHERE id = :id", { id: job.id });
    expect(runGuard(c).stuck).toEqual([t.id]);
    expect(runGuard(c).stuck).toEqual([]);                            // once
  });
});

describe('digest', () => {
  it('posts the daily summary through the notifier, with the weekly flaky digest at most once a week', async () => {
    // Rows are stamped with the wall clock, so the frozen clock starts at now.
    const now = Date.now();
    const day = 24 * 3600_000;
    const clock = new FrozenClock(new Date(now + 1000));
    const c = ctx({}, clock);
    const fid = seedFinding(c);
    c.db.run("UPDATE findings SET confidence_label = 'flaky', replays_total = 3, replays_present = 1, created_at = :at WHERE id = :id", { id: fid, at: new Date(now - day).toISOString() });
    const actor = classifyActor(c);
    const t = c.board.create({ title: 'Saved but reverts', surface: 'ui', primaryFindingId: seedFinding(c) }, actor);
    c.board.transition(t.id, 'triage', actor);
    const d = buildDigest(c);
    expect(d.text).toMatch(/New tickets: 1/);
    expect(d.text).toMatch(/1 in triage/);
    expect(d.text).toMatch(/Weekly flaky digest: 1 flaky finding group/);
    const r = await digestHandler.handle(jc(c, 'digest').job, jc(c, 'digest'));
    expect(r.summary).toMatch(/posted/);
    expect(c.db.repos.audit.list().find((a) => a.action === 'notifier.post')!.detail).toMatch(/Basset daily digest/);
    clock.set(new Date(now + day + 1000));
    expect(buildDigest(c)).toMatchObject({ weekly: false });
    expect(buildDigest(c).text).toMatch(/New tickets: 0/);
    clock.set(new Date(now + 7 * day + 1000));
    expect(buildDigest(c).weekly).toBe(true);
  });
});

describe('housekeeping', () => {
  it('purges evidence past evidence_retention_days and keeps the 7 newest dated backups', async () => {
    const clock = new FrozenClock('2026-11-30T03:00:00Z');
    const dir = mkdtempSync(join(tmpdir(), 'basset-hk-'));
    cleanups.push(() => { execFileSync('rm', ['-rf', dir]); });
    const c = ctx({ evidence: { plugin: 'evidence-local', options: { dir: join(dir, 'evidence') } }, limits: { evidence_retention_days: 30 } }, clock);
    const runDir = join(dir, 'evidence', 'R1');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'old.png'), 'x'); writeFileSync(join(runDir, 'new.png'), 'y');
    const old = new Date('2026-10-01T00:00:00Z');
    utimesSync(join(runDir, 'old.png'), old, old);
    const { job } = c.queue.enqueue({ kind: 'crawl.ui', dedupeKey: 'r', createdBy: 't' });
    const run = c.db.repos.runs.start({ jobId: job.id, role: 'crawl_ui' });
    const ev = c.db.repos.evidence.insert({ runId: run, kind: 'screenshot', uri: 'file:///old.png', mime: 'image/png', sha256: 'x', bytes: 1 });
    c.db.run("UPDATE evidence SET created_at = '2026-10-01T00:00:00Z' WHERE id = :id", { id: ev });
    const bdir = join(c.db.path, '..', 'backups');
    mkdirSync(bdir, { recursive: true });
    for (let d = 1; d <= 8; d++) writeFileSync(join(bdir, `basset-2026-11-${String(d).padStart(2, '0')}.db`), '');
    const r = await housekeepingHandler.handle(jc(c, 'housekeeping').job, jc(c, 'housekeeping'));
    expect(r.summary).toMatch(/purged 1 evidence file\(s\) and 1 row/);
    expect(existsSync(join(runDir, 'old.png'))).toBe(false);
    expect(existsSync(join(runDir, 'new.png'))).toBe(true);
    const kept = readdirSync(bdir).sort();
    expect(kept).toHaveLength(7);
    expect(kept.at(-1)).toBe('basset-2026-11-30.db');
    expect(kept[0]).toBe('basset-2026-11-03.db');
    // The backup is a real database.
    const { openDb } = await import('../src/index.ts');
    const copy = openDb(join(bdir, 'basset-2026-11-30.db'), { migrate: false });
    expect(copy.appliedVersions().length).toBeGreaterThan(4);
    copy.close();
    expect(backup(c).path).toMatch(/basset-2026-11-30\.db$/);           // today's is replaced, not duplicated
  });
});

function shaServer(): Promise<{ url: string; set(sha: string): void; close(): Promise<void> }> {
  let sha = 'none';
  const srv: Server = createServer((_q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ build: { sha } })); });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/version`, set: (s) => { sha = s; },
    close: () => new Promise((r) => srv.close(() => r())),
  })));
}

describe('recheck', () => {
  const T = 180_000;
  const fixer = (spec: JobSpec) => ({ edits: (wd: string) => applyBioFix(wd, branchFor(ticketOf(spec))), envelope: done(spec, fixResult(branchFor(ticketOf(spec)))) });

  async function merged(statusFor: () => 'present' | 'gone'): Promise<{ b: Bench; id: string; srv: Awaited<ReturnType<typeof shaServer>> }> {
    const srv = await shaServer();
    const b = await bench(fixer, { config: { recheck: { deployed_sha_url: srv.url, json_path: 'build.sha' } } });
    cleanups.push(async () => { await b.cleanup(); await srv.close(); });
    setRecheckOptions({ repro: async () => ({ status: statusFor(), output: 'repro output' }) });
    const id = readyTicket(b.ctx);
    await drain(b, 'fix', 'verify');
    b.gh.human('maintainer').merge(prOf(b.ctx, id)!.number!);
    await runCodeHostSync(b.ctx, 'job:sync');
    return { b, id, srv };
  }

  const reg = () => new JobRegistry().register(syncHandler).register(recheckHandler);

  it('waits for the merge SHA to be deployed, then opens a new linked ticket when the bug is still present; merged stays terminal', async () => {
    const { b, id, srv } = await merged(() => 'present');
    const pr = prOf(b.ctx, id)!;
    expect(pr.merge_sha).toMatch(/^[0-9a-f]{40}$/);
    srv.set('0000000000000000000000000000000000000000');                // not deployed yet
    b.ctx.queue.enqueue({ kind: 'sync', dedupeKey: 's1', createdBy: 't' });
    await tick(b.ctx, reg(), { pool: { pollMs: 20 } });
    expect(b.ctx.db.repos.jobs.list({ kind: 'recheck' })).toEqual([]);
    srv.set(pr.merge_sha!);
    b.ctx.queue.enqueue({ kind: 'sync', dedupeKey: 's2', createdBy: 't' });
    await tick(b.ctx, reg(), { pool: { pollMs: 20 } });
    const job = b.ctx.db.repos.jobs.list({ kind: 'recheck' })[0]!;
    expect(job).toMatchObject({ state: 'done', subject: pr.id, dedupe_key: `recheck:${pr.id}` });
    expect(b.ctx.db.repos.tickets.get(id)!.state).toBe('merged');
    const regression = b.ctx.db.repos.tickets.list().find((t) => t.regression_of === id)!;
    expect(regression).toMatchObject({ state: 'needs_human', title: expect.stringMatching(/^Still present after merge/) });
    expect(b.ctx.db.repos.tickets.events(regression.id).map((e) => e.to_state)).toEqual(['new', 'needs_human']);
    expect(JSON.parse(b.ctx.db.repos.findings.get(regression.primary_finding_id)!.evidence_ids)).toHaveLength(1);
    expect(prOf(b.ctx, id)!.rechecked_at).toBeTruthy();
    b.ctx.queue.enqueue({ kind: 'sync', dedupeKey: 's3', createdBy: 't' });
    await tick(b.ctx, reg(), { pool: { pollMs: 20 } });
    expect(b.ctx.db.repos.jobs.list({ kind: 'recheck' })).toHaveLength(1);     // once per merged PR
  }, T);

  it('a later deployment that contains the merge counts; a gone bug only audits a pass', async () => {
    const { b, id, srv } = await merged(() => 'gone');
    const pr = prOf(b.ctx, id)!;
    // A commit on main after the merge: the deployed SHA descends from the merge SHA.
    const wd = mkdtempSync(join(tmpdir(), 'basset-after-'));
    execFileSync('git', ['clone', '--quiet', b.repo.origin, wd]);
    execFileSync('git', ['-C', wd, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '--allow-empty', '--quiet', '-m', 'later']);
    execFileSync('git', ['-C', wd, 'push', '--quiet', 'origin', 'HEAD:main']);
    const later = execFileSync('git', ['-C', wd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    expect(await deployedIncludes(b.ctx, pr.merge_sha!, later)).toBe(true);
    expect(await deployedIncludes(b.ctx, later, pr.merge_sha!)).toBe(false);
    srv.set(later);
    b.ctx.queue.enqueue({ kind: 'sync', dedupeKey: 's1', createdBy: 't' });
    await tick(b.ctx, reg(), { pool: { pollMs: 20 } });
    expect(b.ctx.db.repos.tickets.list().filter((t) => t.regression_of)).toEqual([]);
    expect(b.ctx.db.repos.audit.list({ subject: id }).some((a) => a.action === 'recheck.passed')).toBe(true);
  }, T);
});
