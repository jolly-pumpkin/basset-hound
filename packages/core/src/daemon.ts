// basset daemon and basset tick.
import { iso } from './clock.ts';
import { KEYS } from './control.ts';
import { UserError } from './errors.ts';
import { ulid } from './ids.ts';
import type { JobRegistry } from './jobs/registry.ts';
import type { CoreContext } from './jobs/types.ts';
import { enqueueDueClockJobs, enqueueQueueWork } from './scheduler.ts';
import { ensureSmsWebhook, stopSmsWebhook } from './notify-runtime.ts';
import { SMS_SINK } from './sms-webhook.ts';
import { WorkerPool, type PoolOptions } from './worker.ts';

export interface TickResult { clock: number; queued: number; ranMs: number }

/**
 * One pass: enqueue due clock slots since the last tick, enqueue queue work, run workers
 * until the queue is empty or maxSeconds passes (rescanning for queue work the jobs produced).
 * Job failures are recorded in the db only.
 */
export async function tick(ctx: CoreContext, registry: JobRegistry,
  opts: { maxSeconds?: number; pool?: PoolOptions } = {}): Promise<TickResult> {
  const started = Date.now();
  const fired = enqueueDueClockJobs(ctx, registry);
  const queued = enqueueQueueWork(ctx, registry);
  ctx.db.repos.settings.set(KEYS.lastTick, iso(ctx.clock.now()));
  const deadline = opts.maxSeconds ? started + opts.maxSeconds * 1000 : undefined;
  let total = queued;
  // Jobs can produce queue work (crawls produce findings to classify): scan again after each
  // drain, until a scan finds nothing or the deadline passes.
  for (let pass = 0; pass < 10; pass++) {
    const pool = new WorkerPool(ctx, registry, { pollMs: 100, ...opts.pool });
    await pool.run({ stopWhenIdle: true, deadline });
    if (deadline && Date.now() >= deadline) pool.stop();
    await pool.drain();
    if (deadline && Date.now() >= deadline) break;
    const more = enqueueQueueWork(ctx, registry);
    if (!more) break;
    total += more;
  }
  return { clock: fired.filter((f) => f.created).length, queued: total, ranMs: Date.now() - started };
}

export interface DaemonHandle {
  owner: string;
  pool: WorkerPool;
  /** Resolves once the daemon has drained and released its lock. */
  stopped: Promise<void>;
  /** SIGTERM behaviour: stop claiming, let running jobs finish, release the lock. */
  stop(): Promise<void>;
}

export function startDaemon(ctx: CoreContext, registry: JobRegistry,
  opts: { pool?: PoolOptions; clockTickMs?: number; lockHeartbeatMs?: number } = {}): DaemonHandle {
  const owner = `daemon:${ulid()}`;
  const got = ctx.controls.acquireLock(owner);
  if (!got.ok) {
    const h = got.holder;
    throw new UserError(`Another daemon holds the lock (pid ${h.pid} on ${h.host}, started ${h.started_at}, ` +
      `last heartbeat ${h.heartbeat_at})`);
  }
  ctx.db.repos.audit.insert({ actor: owner, action: 'daemon.start', detail: { pid: process.pid } });
  const pool = new WorkerPool(ctx, registry, opts.pool);
  const stopSignal = new AbortController();
  // The built-in SMS webhook lives in the daemon (design: "a small HTTP endpoint inside the daemon").
  const n = ctx.config.notifications;
  if (n.enabled && n.sink.sms === SMS_SINK) {
    void ensureSmsWebhook(ctx).catch((err: unknown) => ctx.log.error({ err }, 'SMS webhook did not start'));
  }

  const clockTimer = setInterval(() => {
    try { enqueueDueClockJobs(ctx, registry); } catch (err) { ctx.log.error({ err }, 'clock enqueue failed'); }
  }, opts.clockTickMs ?? 1000);
  const queueTimer = setInterval(() => {
    try { enqueueQueueWork(ctx, registry); } catch (err) { ctx.log.error({ err }, 'queue scan failed'); }
  }, ctx.config.schedule.queue_poll_s * 1000);
  const lockTimer = setInterval(() => {
    if (!ctx.controls.heartbeatLock(owner)) {
      ctx.log.error('daemon lock lost; stopping');
      void handle.stop();
    }
  }, opts.lockHeartbeatMs ?? 30_000);

  let stopping: Promise<void> | null = null;
  const running = pool.run({ signal: stopSignal.signal });
  const handle: DaemonHandle = {
    owner,
    pool,
    stopped: Promise.resolve(),
    stop() {
      stopping ??= (async () => {
        clearInterval(clockTimer); clearInterval(queueTimer); clearInterval(lockTimer);
        stopSignal.abort();
        await running;
        await pool.drain();
        await stopSmsWebhook();
        ctx.controls.releaseLock(owner);
        ctx.db.repos.audit.insert({ actor: owner, action: 'daemon.stop' });
      })();
      return stopping;
    },
  };
  handle.stopped = running.then(() => handle.stop());
  return handle;
}
