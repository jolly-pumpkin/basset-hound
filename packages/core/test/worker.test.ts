import { afterEach, describe, expect, it } from 'vitest';
import { defaultRegistry, notImplemented, FrozenClock, latestSlot, enqueueDueClockJobs, startDaemon, tick, WorkerPool, KEYS } from '../src/index.ts';
import { Cron } from 'croner';
import { testContext } from './helpers.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('workers', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('tick runs an echo job through FakeHarness and records the run', async () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const { job } = ctx.queue.enqueue({ kind: 'echo', params: { message: 'hi' }, createdBy: 'test' });
    await tick(ctx, defaultRegistry());
    expect(ctx.db.repos.jobs.get(job.id)!.state).toBe('done');
    const [run] = ctx.db.repos.runs.byJob(job.id);
    expect(run).toMatchObject({ role: 'echo', harness: 'fake', outcome: 'done', result_json: '{"echo":"hi"}' });
  });

  it('a failed outcome retries with backoff; unimplemented kinds fail clearly', async () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const { job } = ctx.queue.enqueue({ kind: 'echo', params: { outcome: 'failed' }, createdBy: 'test' });
    // Every design job kind is built since M7; a registered but unbuilt kind still fails clearly.
    const { job: crawl } = ctx.queue.enqueue({ kind: 'future.kind', createdBy: 'test' });
    await tick(ctx, defaultRegistry().register(notImplemented('future.kind')));
    expect(ctx.db.repos.jobs.get(job.id)).toMatchObject({ state: 'queued', attempts: 1, error: 'echo run ended failed' });
    expect(ctx.db.repos.jobs.get(crawl.id)!.error).toMatch(/not implemented yet \(lands in a later milestone\)/);
  });

  it('enforces the job timeout', async () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const { job } = ctx.queue.enqueue({ kind: 'echo', params: { delay_ms: 5000, timeout_ms: 100 }, createdBy: 'test' });
    await tick(ctx, defaultRegistry());
    const after = ctx.db.repos.jobs.get(job.id)!;
    expect(after.state).toBe('queued');
    expect(after.error).toMatch(/timeout after 100 ms/);
    expect(ctx.db.repos.runs.byJob(job.id)[0]!.outcome).toBe('timeout');
  });

  it('respects concurrency per kind', async () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    // echo is not a configurable kind, so unlisted kinds default to 1; raise it for this test.
    const pool1 = new WorkerPool(ctx, defaultRegistry());
    ctx.queue.enqueue({ kind: 'echo', subject: 'x', params: { delay_ms: 300 }, createdBy: 'test' });
    ctx.queue.enqueue({ kind: 'echo', subject: 'y', params: { delay_ms: 300 }, createdBy: 'test' });
    expect(pool1.claimOne()).not.toBeNull();
    expect(pool1.claimOne()).toBeNull();
    await pool1.drain();
    (ctx.config.concurrency as Record<string, number>).echo = 2;
    for (let i = 0; i < 5; i++) ctx.queue.enqueue({ kind: 'echo', subject: String(i), params: { delay_ms: 300 }, createdBy: 'test' });
    const pool = new WorkerPool(ctx, defaultRegistry(), { pollMs: 20 });
    expect(pool.claimOne()).not.toBeNull();
    expect(pool.claimOne()).not.toBeNull();
    expect(pool.claimOne()).toBeNull();
    expect(pool.inFlight).toBe(2);
    await pool.drain();
  });

  it('pause blocks claims of a kind; resume restores them', async () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const { job } = ctx.queue.enqueue({ kind: 'echo', createdBy: 'test' });
    ctx.controls.pause({ kind: 'echo' }, 'human:t');
    await tick(ctx, defaultRegistry());
    expect(ctx.db.repos.jobs.get(job.id)!.state).toBe('queued');
    ctx.controls.resume({ kind: 'echo' }, 'human:t');
    await tick(ctx, defaultRegistry());
    expect(ctx.db.repos.jobs.get(job.id)!.state).toBe('done');
  });

  it('kill switch aborts running jobs and stops claims', async () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const { job } = ctx.queue.enqueue({ kind: 'echo', subject: 'a', params: { delay_ms: 10_000 }, createdBy: 'test' });
    const { job: other } = ctx.queue.enqueue({ kind: 'echo', subject: 'b', createdBy: 'test', notBefore: new Date(Date.now() + 500) });
    const pool = new WorkerPool(ctx, defaultRegistry(), { pollMs: 20 });
    const running = pool.run({ stopWhenIdle: true });
    await wait(100);
    expect(ctx.db.repos.jobs.get(job.id)!.state).toBe('running');
    ctx.controls.kill('human:t');
    ctx.queue.cancelQueued('killed');
    await running; await pool.drain();
    expect(ctx.db.repos.jobs.get(job.id)!.state).toBe('cancelled');
    expect(ctx.db.repos.jobs.get(other.id)!.state).toBe('cancelled');
  });
});

describe('scheduler', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('latestSlot finds the most recent slot in (after, now]', () => {
    const cron = new Cron('0 * * * *', { timezone: 'UTC', paused: true });
    expect(latestSlot(cron, new Date('2026-11-28T10:00:00Z'), new Date('2026-11-28T12:30:00Z'))?.toISOString())
      .toBe('2026-11-28T12:00:00.000Z');
    expect(latestSlot(cron, new Date('2026-11-28T12:00:00Z'), new Date('2026-11-28T12:59:59Z'))).toBeNull();
  });

  it('fires each clock slot once, coalesces missed slots, and survives restarts', () => {
    const clock = new FrozenClock('2026-11-28T10:00:30Z');
    // sync (every 5 min) is off here so the hourly guard slots are easy to follow.
    const ctx = { ...testContext({ schedule: { sync: null } }), clock }; cleanups.push(ctx.cleanup);
    const reg = defaultRegistry();
    expect(enqueueDueClockJobs(ctx, reg)).toEqual([]);               // first sight: no backlog
    clock.set('2026-11-28T10:30:00Z');
    expect(enqueueDueClockJobs(ctx, reg)).toEqual([]);               // guard is hourly
    clock.set('2026-11-28T11:00:05Z');
    expect(enqueueDueClockJobs(ctx, reg)).toEqual([{ kind: 'guard', slot: '2026-11-28T11:00:00.000Z', created: true }]);
    expect(enqueueDueClockJobs(ctx, reg)).toEqual([]);               // same slot never twice
    // Even after the job finished (dedupe index no longer covers it), the slot does not refire.
    ctx.db.run("UPDATE jobs SET state = 'done'");
    expect(enqueueDueClockJobs({ ...ctx }, reg)).toEqual([]);
    clock.set('2026-11-28T15:10:00Z');                              // down for 4 hours
    expect(enqueueDueClockJobs(ctx, reg)).toEqual([{ kind: 'guard', slot: '2026-11-28T15:00:00.000Z', created: true }]);
    expect(ctx.db.repos.settings.get(KEYS.lastSlot('guard'))).toBe('2026-11-28T15:00:00.000Z');
    // digest runs on weekdays at 17:00 only (2026-11-28 is a Saturday).
    expect(ctx.db.repos.jobs.list({ kind: 'digest' })).toHaveLength(0);
  });
});

describe('daemon', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('takes the lock, refuses a second daemon, runs work, and drains on stop', async () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const d = startDaemon(ctx, defaultRegistry(), { pool: { pollMs: 20 } });
    expect(() => startDaemon(ctx, defaultRegistry())).toThrow(/Another daemon holds the lock/);
    const { job } = ctx.queue.enqueue({ kind: 'echo', params: { delay_ms: 200 }, createdBy: 'test' });
    await wait(100);
    expect(ctx.db.repos.jobs.get(job.id)!.state).toBe('running');
    await d.stop();                                   // SIGTERM path: running job finishes
    expect(ctx.db.repos.jobs.get(job.id)!.state).toBe('done');
    expect(ctx.controls.lock()).toBeNull();
  });

  it('treats a lock without heartbeat for 5 minutes as stale', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    ctx.db.repos.settings.set(KEYS.daemonLock, { pid: 1, host: 'gone', owner: 'daemon:old',
      started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: new Date(Date.now() - 6 * 60_000).toISOString() });
    const got = ctx.controls.acquireLock('daemon:new');
    expect(got.ok).toBe(true);
  });
});
