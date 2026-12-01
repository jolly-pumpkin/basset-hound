// Job queue: enqueue, claim with lease, heartbeat, complete, requeue, dead-letter.
// Lease and not_before comparisons use SQLite's clock so every process agrees on "now".
import { iso, SQL_NOW } from './clock.ts';
import type { Db, JobRow } from './db/index.ts';
import { UserError } from './errors.ts';
import { ulid } from './ids.ts';

export const LEASE_SECONDS = 120;
export const HEARTBEAT_MS = 30_000;
export const BACKOFF_SECONDS = 5 * 60;

export interface EnqueueOpts {
  kind: string;
  subject?: string | null;
  /** Defaults to kind:subject (or kind alone). Clock jobs pass kind:<slot>. */
  dedupeKey?: string;
  params?: Record<string, unknown>;
  priority?: number;
  notBefore?: Date;
  maxAttempts?: number;
  createdBy: string;            // scheduler | cli:<user> | job:<id>
}

export interface EnqueueResult { job: JobRow; created: boolean }

export interface FinishHooks {
  /** Called when a job goes dead, so the subject ticket can move to needs_human. */
  onDead?: (job: JobRow, error: string) => void;
}

/** The claim statement from the technical design, run inside BEGIN IMMEDIATE. */
const CLAIM_SQL = `UPDATE jobs SET state = 'running', lease_owner = :worker, attempts = attempts + 1,
       lease_until = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+${LEASE_SECONDS} seconds')
WHERE id = (
  SELECT id FROM jobs
  WHERE state = 'queued' AND kind IN (SELECT value FROM json_each(:kinds))
    AND not_before <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  ORDER BY priority DESC, not_before, created_at LIMIT 1)
RETURNING *;`;

/** SQLITE_BUSY that outlasted busy_timeout (several processes contending for the write lock). */
function isBusy(e: unknown): boolean {
  const err = e as { code?: string; errcode?: number; message?: string };
  return err?.errcode === 5 || err?.code === 'SQLITE_BUSY' || /database is locked/i.test(err?.message ?? '');
}

/**
 * Retries a write a few times when SQLITE_BUSY outlasts busy_timeout (5 s per attempt). Each
 * operation is one short transaction, so a retry is safe: it either committed or did nothing.
 */
export function retryBusy<T>(fn: () => T, attempts = 4): T {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (e) {
      if (!isBusy(e) || i >= attempts) throw e;
    }
  }
}

export class Queue {
  readonly #db: Db;
  constructor(db: Db) { this.#db = db; }

  /** The dedupe key enqueue uses: the given one, else kind:subject (or kind alone). */
  dedupeKeyFor(o: Pick<EnqueueOpts, 'kind' | 'subject' | 'dedupeKey'>): string {
    return o.dedupeKey ?? (o.subject ? `${o.kind}:${o.subject}` : o.kind);
  }

  /** The active (queued or running) job with this dedupe key, if any. */
  active(dedupeKey: string): JobRow | null {
    return this.#db.get<JobRow>("SELECT * FROM jobs WHERE dedupe_key = :k AND state IN ('queued','running')", { k: dedupeKey }) ?? null;
  }

  /** A queued job (typically one waiting out its retry backoff) becomes claimable now; its old error is cleared. */
  retryNow(jobId: string): JobRow {
    const job = this.#db.repos.jobs.get(jobId);
    if (!job) throw new UserError(`no job ${jobId}`);
    if (job.state !== 'queued') {
      throw new UserError(`job ${jobId} is ${job.state}; only a queued job can be retried (enqueue a fresh one with basset run ${job.kind})`);
    }
    this.#db.run(`UPDATE jobs SET not_before = :now, error = NULL WHERE id = :id AND state = 'queued'`,
      { id: jobId, now: iso(new Date(Date.now() - 1)) });
    return this.#db.repos.jobs.get(jobId)!;
  }

  /** Cancels one queued job. A running job is stopped with the kill switch instead. */
  cancel(jobId: string, reason: string): JobRow {
    const job = this.#db.repos.jobs.get(jobId);
    if (!job) throw new UserError(`no job ${jobId}`);
    if (job.state === 'running') throw new UserError(`job ${jobId} is running; basset kill stops running jobs`);
    if (job.state !== 'queued') throw new UserError(`job ${jobId} is already ${job.state}`);
    this.#db.run(`UPDATE jobs SET state = 'cancelled', finished_at = :now, error = :reason WHERE id = :id AND state = 'queued'`,
      { id: jobId, now: iso(), reason });
    return this.#db.repos.jobs.get(jobId)!;
  }

  /** Idempotent: an active (queued or running) job with the same dedupe key is returned instead. */
  enqueue(o: EnqueueOpts): EnqueueResult {
    const dedupeKey = this.dedupeKeyFor(o);
    const id = ulid();
    const now = iso();
    const inserted = this.#db.run(`INSERT INTO jobs (id, kind, subject, dedupe_key, params, state, priority,
        not_before, max_attempts, created_by, created_at)
      VALUES (:id, :kind, :subject, :dedupe, :params, 'queued', :priority, :notBefore, :maxAttempts, :createdBy, :now)
      ON CONFLICT (dedupe_key) WHERE state IN ('queued','running') DO NOTHING`, {
      id, kind: o.kind, subject: o.subject ?? null, dedupe: dedupeKey, params: JSON.stringify(o.params ?? {}),
      priority: o.priority ?? 0, notBefore: iso(o.notBefore ?? new Date(Date.now() - 1)),
      maxAttempts: o.maxAttempts ?? 2, createdBy: o.createdBy, now,
    });
    if (inserted.changes === 1) return { job: this.#db.repos.jobs.get(id)!, created: true };
    const existing = this.#db.get<JobRow>(
      "SELECT * FROM jobs WHERE dedupe_key = :k AND state IN ('queued','running')", { k: dedupeKey });
    return { job: existing!, created: false };
  }

  claim(worker: string, kinds: readonly string[]): JobRow | null {
    if (!kinds.length) return null;
    return retryBusy(() => this.#db.tx(() =>
      this.#db.get<JobRow>(CLAIM_SQL, { worker, kinds: JSON.stringify(kinds) }) ?? null));
  }

  /** Extends the lease. Returns false when the lease was lost (the job must abort). */
  heartbeat(jobId: string, worker: string): boolean {
    // BEGIN IMMEDIATE takes the write lock first, so a concurrent writer makes this wait (busy_timeout)
    // instead of failing with SQLITE_BUSY_SNAPSHOT, which an autocommit read-then-write gets in WAL mode.
    const r = retryBusy(() => this.#db.tx(() => this.#db.run(`UPDATE jobs SET lease_until = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+${LEASE_SECONDS} seconds')
      WHERE id = :id AND lease_owner = :worker AND state = 'running'`, { id: jobId, worker })));
    return r.changes === 1;
  }

  /** Marks a job done. Returns false if this worker no longer holds the lease. */
  complete(jobId: string, worker: string): boolean {
    const r = retryBusy(() => this.#db.tx(() => this.#db.run(`UPDATE jobs SET state = 'done', finished_at = :now, lease_owner = NULL, lease_until = NULL,
      error = NULL WHERE id = :id AND lease_owner = :worker AND state = 'running'`, { id: jobId, worker, now: iso() })));
    return r.changes === 1;
  }

  /**
   * Records a failure: back to queued with not_before = now + 5 min × attempts while
   * attempts < max_attempts, else dead (and hooks.onDead runs inside the same transaction).
   */
  fail(jobId: string, worker: string | null, error: string, hooks: FinishHooks = {}): JobRow | null {
    return this.#db.tx(() => {
      const job = this.#db.repos.jobs.get(jobId);
      if (!job || job.state !== 'running') return null;
      if (worker !== null && job.lease_owner !== worker) return null;
      return this.#retryOrDead(job, error, hooks);
    });
  }

  /** guard: requeue every running job whose lease has expired, counting it as an attempt. */
  requeueExpired(hooks: FinishHooks = {}): JobRow[] {
    return this.#db.tx(() => {
      const expired = this.#db.all<JobRow>(
        `SELECT * FROM jobs WHERE state = 'running' AND lease_until < ${SQL_NOW}`);
      return expired.map((j) => this.#retryOrDead(j, `lease expired (owner ${j.lease_owner})`, hooks));
    });
  }

  /** Kill switch: cancel every queued job. Returns how many were cancelled. */
  cancelQueued(reason: string): number {
    return this.#db.run(`UPDATE jobs SET state = 'cancelled', finished_at = :now, error = :reason WHERE state = 'queued'`,
      { now: iso(), reason }).changes;
  }

  /** Marks a running job cancelled (kill switch drained it). */
  cancelRunning(jobId: string, worker: string, reason: string): boolean {
    return this.#db.run(`UPDATE jobs SET state = 'cancelled', finished_at = :now, error = :reason,
      lease_owner = NULL, lease_until = NULL WHERE id = :id AND lease_owner = :worker AND state = 'running'`,
    { id: jobId, worker, reason, now: iso() }).changes === 1;
  }

  runningCounts(): Map<string, number> {
    const rows = this.#db.all<{ kind: string; n: number }>(
      "SELECT kind, COUNT(*) AS n FROM jobs WHERE state = 'running' GROUP BY kind");
    return new Map(rows.map((r) => [r.kind, r.n]));
  }

  pendingCount(kinds?: readonly string[]): number {
    const row = kinds
      ? this.#db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued','running')
          AND kind IN (SELECT value FROM json_each(:kinds))`, { kinds: JSON.stringify(kinds) })
      : this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued','running')");
    return row?.n ?? 0;
  }

  #retryOrDead(job: JobRow, error: string, hooks: FinishHooks): JobRow {
    if (job.attempts < job.max_attempts) {
      this.#db.run(`UPDATE jobs SET state = 'queued', lease_owner = NULL, lease_until = NULL, error = :error,
        not_before = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || (:backoff * attempts) || ' seconds')
        WHERE id = :id`, { id: job.id, error, backoff: BACKOFF_SECONDS });
    } else {
      this.#db.run(`UPDATE jobs SET state = 'dead', lease_owner = NULL, lease_until = NULL, error = :error,
        finished_at = :now WHERE id = :id`, { id: job.id, error, now: iso() });
      hooks.onDead?.(job, error);
    }
    return this.#db.repos.jobs.get(job.id)!;
  }
}
