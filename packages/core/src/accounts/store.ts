// provisioned_accounts (migration 0006): every account Basset created, so a person can always find
// and clean one up. No password column: secrets live in accounts/secrets.ts files.
import { iso } from '../clock.ts';
import type { Db } from '../db/index.ts';
import { ulid } from '../ids.ts';

export const PROVISIONED_STATUSES = ['pending', 'live', 'exposed', 'retired', 'retire_failed', 'orphaned'] as const;
export type ProvisionedStatus = (typeof PROVISIONED_STATUSES)[number];

export interface ProvisionedRow {
  id: string; role: string; label: string; email: string | null; username: string | null; notify: number;
  created_at: string; created_by_job: string | null; status: ProvisionedStatus; retired_at: string | null; last_used_at: string | null;
}

export class ProvisionedAccounts {
  readonly #db: Db;
  constructor(db: Db) { this.#db = db; }

  get(id: string): ProvisionedRow | undefined {
    return this.#db.get<ProvisionedRow>('SELECT * FROM provisioned_accounts WHERE id = :id', { id });
  }

  list(q: { status?: ProvisionedStatus | ProvisionedStatus[]; role?: string } = {}): ProvisionedRow[] {
    const where: string[] = [];
    const statuses = q.status === undefined ? [] : Array.isArray(q.status) ? q.status : [q.status];
    if (statuses.length) where.push(`status IN (${statuses.map((s) => `'${s}'`).join(',')})`);
    if (q.role) where.push('role = :role');
    return this.#db.all<ProvisionedRow>(`SELECT * FROM provisioned_accounts ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at, id`, { role: q.role });
  }

  insert(r: { role: string; label: string; status: ProvisionedStatus; jobId?: string | null; email?: string | null;
    username?: string | null; notify?: boolean; at?: Date }): ProvisionedRow {
    const id = `acct_${ulid().toLowerCase()}`;
    this.#db.run(`INSERT INTO provisioned_accounts (id, role, label, email, username, notify, created_at, created_by_job, status)
      VALUES (:id, :role, :label, :email, :username, :notify, :at, :job, :status)`, {
      id, role: r.role, label: r.label, email: r.email ?? null, username: r.username ?? null, notify: r.notify ? 1 : 0,
      at: iso(r.at), job: r.jobId ?? null, status: r.status,
    });
    return this.get(id)!;
  }

  update(id: string, p: Partial<Pick<ProvisionedRow, 'email' | 'username' | 'status' | 'retired_at' | 'last_used_at'>> & { notify?: boolean }): void {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined) continue;
      sets.push(`${k} = :${k}`);
      params[k] = k === 'notify' ? (v ? 1 : 0) : v;
    }
    if (sets.length) this.#db.run(`UPDATE provisioned_accounts SET ${sets.join(', ')} WHERE id = :id`, params as never);
  }

  /** Accounts that may still exist in the app (everything not retired): what max_live counts. */
  countAlive(): number {
    return this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM provisioned_accounts WHERE status != 'retired'")?.n ?? 0;
  }

  /** Creations started since `since` (max_per_day). */
  countSince(since: Date): number {
    return this.#db.get<{ n: number }>('SELECT COUNT(*) AS n FROM provisioned_accounts WHERE created_at > :since', { since: iso(since) })?.n ?? 0;
  }

  countByJob(jobId: string, role: string): number {
    return this.#db.get<{ n: number }>('SELECT COUNT(*) AS n FROM provisioned_accounts WHERE created_by_job = :job AND role = :role',
      { job: jobId, role })?.n ?? 0;
  }

  /** Live accounts nobody has used yet, per role: the pool. Exposed accounts never count. */
  pooled(role: string): ProvisionedRow[] {
    return this.#db.all<ProvisionedRow>(`SELECT * FROM provisioned_accounts WHERE role = :role AND status = 'live' AND last_used_at IS NULL
      ORDER BY created_at, id`, { role });
  }

  /** Takes one unused live account from the pool (marks it used), or undefined. */
  take(role: string, at: Date): ProvisionedRow | undefined {
    return this.#db.tx(() => {
      const row = this.pooled(role)[0];
      if (!row) return undefined;
      this.update(row.id, { last_used_at: iso(at) });
      return this.get(row.id);
    });
  }
}
