// Worker loop: claim within concurrency limits, heartbeat, run the handler, complete or fail.
// The CLI (`run --wait`), `basset tick` and `basset daemon` all use this same code.
import { hostname } from 'node:os';
import { ulid } from './ids.ts';
import type { JobRow } from './db/index.ts';
import { checkSpend } from './jobs/guard.ts';
import { deadJobHook } from './jobs/hooks.ts';
import type { JobRegistry } from './jobs/registry.ts';
import type { CoreContext, JobHandler } from './jobs/types.ts';
import { HEARTBEAT_MS } from './queue.ts';

export const KILL_GRACE_MS = 30_000;

export interface PoolOptions {
  /** Restrict to these kinds (default: every registered kind). */
  kinds?: readonly string[];
  /** Milliseconds between claim attempts when nothing is claimable. */
  pollMs?: number;
  heartbeatMs?: number;
  killGraceMs?: number;
  workerId?: string;
}

interface InFlight {
  job: JobRow;
  controller: AbortController;
  done: Promise<void>;
  killed: boolean;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

export function defaultTimeoutMs(ctx: CoreContext, handler: JobHandler, job: JobRow): number {
  if (handler.timeoutMs) return handler.timeoutMs(ctx, job);
  const role = handler.role;
  const s = role ? ctx.config.harness.timeout_s[role] : undefined;
  return (s ?? 600) * 1000;
}

export class WorkerPool {
  readonly id: string;
  readonly #ctx: CoreContext;
  readonly #registry: JobRegistry;
  readonly #opts: Required<Omit<PoolOptions, 'kinds' | 'workerId'>> & { kinds?: readonly string[] };
  readonly #inFlight = new Map<string, InFlight>();
  #stopping = false;
  #wake: AbortController = new AbortController();

  constructor(ctx: CoreContext, registry: JobRegistry, opts: PoolOptions = {}) {
    this.#ctx = ctx;
    this.#registry = registry;
    this.id = opts.workerId ?? `${hostname()}:${process.pid}:${ulid().slice(-6)}`;
    this.#opts = {
      kinds: opts.kinds,
      pollMs: opts.pollMs ?? 1000,
      heartbeatMs: opts.heartbeatMs ?? HEARTBEAT_MS,
      killGraceMs: opts.killGraceMs ?? KILL_GRACE_MS,
    };
  }

  get inFlight(): number { return this.#inFlight.size; }

  /** Kinds this pool may claim right now: not paused, under their concurrency limit. */
  claimableKinds(): string[] {
    const { controls, config, queue } = this.#ctx;
    if (controls.killState()) return [];
    const running = queue.runningCounts();
    const kinds = this.#opts.kinds ?? this.#registry.kinds();
    return kinds.filter((k) => {
      if (controls.blocked(k)) return false;
      const limit = (config.concurrency as Record<string, number | undefined>)[k] ?? 1;
      return (running.get(k) ?? 0) < limit;
    });
  }

  /** Claims and starts at most one job. Returns the job started, or null. */
  claimOne(): JobRow | null {
    if (this.#stopping) return null;
    const kinds = this.claimableKinds();
    const job = this.#ctx.queue.claim(this.id, kinds);
    if (!job) return null;
    this.#start(job);
    return job;
  }

  /**
   * Runs until `until()` returns true (checked between claims), or stop() is called.
   * With `stopWhenIdle`, returns once nothing is claimable and nothing is in flight.
   */
  async run(opts: { stopWhenIdle?: boolean; deadline?: number; signal?: AbortSignal;
    until?: () => boolean } = {}): Promise<void> {
    while (!this.#stopping) {
      if (opts.signal?.aborted) break;
      if (opts.deadline && Date.now() >= opts.deadline) break;
      if (opts.until?.()) break;
      this.#enforceKillSwitch();
      const started = this.claimOne();
      if (started) continue;
      if (opts.stopWhenIdle && this.#inFlight.size === 0) break;
      this.#wake = new AbortController();
      await sleep(this.#opts.pollMs, this.#wake.signal);
    }
  }

  /** Stop claiming; wait for running jobs to finish (they end on their own timeout at the latest). */
  async drain(): Promise<void> {
    this.#stopping = true;
    this.#wake.abort();
    await Promise.allSettled([...this.#inFlight.values()].map((f) => f.done));
  }

  stop(): void { this.#stopping = true; this.#wake.abort(); }

  /** Kill switch: running jobs are aborted (adapters SIGTERM their harness) and get a grace period. */
  #enforceKillSwitch(): void {
    if (!this.#ctx.controls.killState()) return;
    for (const f of this.#inFlight.values()) {
      if (f.killed) continue;
      f.killed = true;
      f.controller.abort(new Error('killed'));
      setTimeout(() => {
        if (this.#inFlight.has(f.job.id)) {
          this.#ctx.queue.cancelRunning(f.job.id, this.id, 'killed: did not exit within grace period');
          this.#inFlight.delete(f.job.id);
        }
      }, this.#opts.killGraceMs).unref?.();
    }
  }

  #start(job: JobRow): void {
    const ctx = this.#ctx;
    const handler = this.#registry.get(job.kind);
    const controller = new AbortController();
    const entry: InFlight = { job, controller, killed: false, done: Promise.resolve() };
    entry.done = (async () => {
      const log = ctx.log.child({ job: job.id, kind: job.kind, attempt: job.attempts });
      let leaseLost = false;
      const hb = setInterval(() => {
        if (!ctx.queue.heartbeat(job.id, this.id)) {
          leaseLost = true;
          controller.abort(new Error('lease lost'));
        }
      }, this.#opts.heartbeatMs);
      let timedOut = false;
      const timeoutMs = handler ? defaultTimeoutMs(ctx, handler, job) : 0;
      const timer = timeoutMs ? setTimeout(() => { timedOut = true; controller.abort(new Error('timeout')); }, timeoutMs) : null;
      try {
        if (!handler) throw new Error(`unknown job kind ${job.kind}`);
        log.info('job started');
        const result = await handler.handle(job, {
          ...ctx, log, job, params: JSON.parse(job.params) as Record<string, unknown>,
          actor: `job:${job.id}`, signal: controller.signal,
        });
        if (entry.killed) {
          ctx.queue.cancelRunning(job.id, this.id, 'killed');
        } else if (!ctx.queue.complete(job.id, this.id)) {
          log.warn('lease lost before completion; result discarded');
        } else {
          log.info({ outcome: result.outcome, summary: result.summary }, 'job done');
        }
      } catch (err) {
        const msg = timedOut ? `timeout after ${timeoutMs} ms` : leaseLost ? 'lease lost'
          : (err as Error)?.message ?? String(err);
        if (entry.killed) {
          ctx.queue.cancelRunning(job.id, this.id, 'killed');
          log.warn('job cancelled by kill switch');
        } else if (!leaseLost) {
          const after = ctx.queue.fail(job.id, this.id, msg, { onDead: deadJobHook(ctx) });
          log.error({ error: msg, state: after?.state }, 'job failed');
        } else {
          log.error('job aborted: lease lost');
        }
      } finally {
        clearInterval(hb);
        if (timer) clearTimeout(timer);
        // The daily spend cap stops work between guard ticks too (technical design: "spend caps pause all work").
        try { if (checkSpend(ctx, 'worker').paused) log.warn('daily spend cap reached: all work paused'); } catch { /* never fail a job on this */ }
        this.#inFlight.delete(job.id);
        this.#wake.abort();
      }
    })();
    this.#inFlight.set(job.id, entry);
  }
}
