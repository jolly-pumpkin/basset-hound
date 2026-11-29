import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Board, runGuard, type JobRow } from '../src/index.ts';
import { runGuard as guard } from '../src/jobs/guard.ts';
import { classifyActor, seedFinding, testContext } from './helpers.ts';

const WORKER = fileURLToPath(new URL('./fixtures/claim-worker.ts', import.meta.url));

function runWorker(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [WORKER, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`worker exited ${code}: ${err}`))));
  });
}

describe('queue', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('enqueue is idempotent while a job with the same dedupe key is active', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const a = ctx.queue.enqueue({ kind: 'echo', subject: 't1', createdBy: 'test' });
    const b = ctx.queue.enqueue({ kind: 'echo', subject: 't1', createdBy: 'test' });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.job.id).toBe(a.job.id);
    expect(a.job.dedupe_key).toBe('echo:t1');
    const claimed = ctx.queue.claim('w1', ['echo'])!;
    expect(ctx.queue.enqueue({ kind: 'echo', subject: 't1', createdBy: 'test' }).created).toBe(false);
    ctx.queue.complete(claimed.id, 'w1');
    expect(ctx.queue.enqueue({ kind: 'echo', subject: 't1', createdBy: 'test' }).created).toBe(true);
  });

  it('claims by priority then age, only kinds asked for, only when due', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const low = ctx.queue.enqueue({ kind: 'echo', subject: 'low', createdBy: 'test' }).job;
    const high = ctx.queue.enqueue({ kind: 'echo', subject: 'high', priority: 5, createdBy: 'test' }).job;
    ctx.queue.enqueue({ kind: 'echo', subject: 'later', notBefore: new Date(Date.now() + 3600e3), createdBy: 'test' });
    ctx.queue.enqueue({ kind: 'guard', createdBy: 'test' });
    expect(ctx.queue.claim('w', ['echo'])!.id).toBe(high.id);
    const second = ctx.queue.claim('w', ['echo'])!;
    expect(second).toMatchObject({ id: low.id, state: 'running', lease_owner: 'w', attempts: 1 });
    expect(new Date(second.lease_until!).getTime()).toBeGreaterThan(Date.now() + 100e3);
    expect(ctx.queue.claim('w', ['echo'])).toBeNull();
    expect(ctx.queue.claim('w', [])).toBeNull();
  });

  it('heartbeat extends only the owner\'s lease and reports a lost lease', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    ctx.queue.enqueue({ kind: 'echo', createdBy: 'test' });
    const job = ctx.queue.claim('w1', ['echo'])!;
    expect(ctx.queue.heartbeat(job.id, 'w1')).toBe(true);
    expect(ctx.queue.heartbeat(job.id, 'w2')).toBe(false);
    expect(ctx.queue.complete(job.id, 'w2')).toBe(false);
  });

  it('failure backs off 5 min × attempts, then goes dead and moves the subject ticket to needs_human', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const board = new Board(ctx.db);
    const t = board.create({ title: 't', surface: 'ui', primaryFindingId: seedFinding(ctx) }, classifyActor(ctx));
    board.transition(t.id, 'triage', 'job:c');
    board.decide(t.id, 'approve', { actor: 'human:a' });
    board.transition(t.id, 'fixing', 'job:fix');
    const { job } = ctx.queue.enqueue({ kind: 'fix', subject: t.id, createdBy: 'test' });
    ctx.queue.claim('w', ['fix']);
    const onDead = (j: JobRow, e: string) => board.transition(j.subject!, 'needs_human', `job:${j.id}`, e);
    const retried = ctx.queue.fail(job.id, 'w', 'boom', { onDead })!;
    expect(retried.state).toBe('queued');
    const delay = new Date(retried.not_before).getTime() - Date.now();
    expect(delay).toBeGreaterThan(290e3);
    expect(delay).toBeLessThan(310e3);
    ctx.db.run('UPDATE jobs SET not_before = :t WHERE id = :id', { id: job.id, t: new Date(Date.now() - 1000).toISOString() });
    ctx.queue.claim('w', ['fix']);
    const dead = ctx.queue.fail(job.id, 'w', 'boom again', { onDead })!;
    expect(dead).toMatchObject({ state: 'dead', error: 'boom again', attempts: 2 });
    expect(board.get(t.id).state).toBe('needs_human');
  });

  it('kill switch cancels queued jobs', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    ctx.queue.enqueue({ kind: 'echo', subject: 'a', createdBy: 'test' });
    ctx.queue.enqueue({ kind: 'echo', subject: 'b', createdBy: 'test' });
    expect(ctx.queue.cancelQueued('kill')).toBe(2);
    expect(ctx.db.repos.jobs.list({ state: 'cancelled' })).toHaveLength(2);
  });

  it('4 worker processes × 10,000 claims: zero double claims', async () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const N = 10_000; const W = 4;
    ctx.db.tx(() => {
      for (let i = 0; i < N * W; i++) ctx.queue.enqueue({ kind: 'echo', subject: String(i), createdBy: 'test' });
    });
    // Start barrier (ready files): process start-up skew must not let one worker drain the queue before the others begin.
    const outputs = await Promise.all(Array.from({ length: W }, (_, i) => runWorker([ctx.db.path, `w${i}`, String(N * W), String(W)])));
    for (let i = 0; i < W; i++) rmSync(`${ctx.db.path}.ready.w${i}`, { force: true });
    const lists = outputs.map((o) => JSON.parse(o) as string[]);
    const all = lists.flat();
    expect(all).toHaveLength(N * W);
    expect(new Set(all).size).toBe(N * W);
    expect(lists.every((l) => l.length > 0)).toBe(true);   // all four actually competed
    const stats = ctx.db.get<{ done: number; max_attempts: number }>(
      "SELECT SUM(state = 'done') AS done, MAX(attempts) AS max_attempts FROM jobs");
    expect(stats).toEqual({ done: N * W, max_attempts: 1 });
  }, 180_000);

  it('a killed worker\'s job is requeued by guard after lease expiry', async () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const { job } = ctx.queue.enqueue({ kind: 'echo', createdBy: 'test' });
    const p = spawn(process.execPath, [WORKER, ctx.db.path, 'doomed', '1', 'hold'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const claimed = await new Promise<string>((resolve) => p.stdout.once('data', (d) => resolve(JSON.parse(String(d)).claimed)));
    expect(claimed).toBe(job.id);
    p.kill('SIGKILL');
    await new Promise((r) => p.once('exit', r));
    expect(ctx.db.repos.jobs.get(job.id)).toMatchObject({ state: 'running', lease_owner: 'doomed' });
    // Lease still valid: guard leaves it alone.
    expect(guard(ctx)).toMatchObject({ requeued: 0, dead: 0, paused: [] });
    // Simulate the 120 s lease running out.
    ctx.db.run('UPDATE jobs SET lease_until = :t WHERE id = :id', { id: job.id, t: new Date(Date.now() - 1000).toISOString() });
    expect(runGuard(ctx)).toMatchObject({ requeued: 1, dead: 0, paused: [] });
    expect(ctx.db.repos.jobs.get(job.id)).toMatchObject({ state: 'queued', lease_owner: null, attempts: 1 });
    expect(ctx.db.repos.jobs.get(job.id)!.error).toMatch(/lease expired/);
  }, 30_000);
});
