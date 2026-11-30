// The scout's facts (technical design, "Onboarding scout"; table `facts` in 0001_init.sql). Code
// and prompts rely only on `active` facts. A fact is proposed first; code verifies it, and a
// verified fact goes active at once (design addendum 31). Unverified ones wait for a human in
// `basset map review` / `basset notes review`. Activating supersedes the active fact with the same
// kind, account role and key in one transaction, so `facts_active` stays unique.
//
// Secrets stay out: every value and note is checked against every loaded secret and common token
// patterns before it is written, and the write is refused on a match.
import { iso } from './clock.ts';
import type { Db } from './db/index.ts';
import { ulid } from './ids.ts';
import { createRedactor } from './log.ts';

export const FACT_KINDS = ['capability', 'login_recipe', 'logged_in_check', 'interruption', 'readiness',
  'notification', 'quirk', 'repo_setup', 'account_recipe', 'retire_recipe'] as const;
export type FactKind = (typeof FACT_KINDS)[number];
export type FactStatus = 'proposed' | 'active' | 'superseded' | 'rejected';

export interface FactRow {
  id: string; kind: FactKind; account_role: string | null; key: string; value: string; note: string | null;
  status: FactStatus; verified_at: string | null; verify_detail: string | null; source_run_id: string | null;
  reviewed_by: string | null; reviewed_at: string | null; created_at: string;
}

export class SecretInFactError extends Error {
  constructor(where: string) {
    super(`refused to write ${where}: it contains a secret value or a token pattern (facts and notes hold placeholders only)`);
  }
}

/** Throws SecretInFactError when `text` holds a loaded secret or a common token pattern. */
export function assertNoSecret(secrets: readonly string[], text: string, where = 'a fact'): void {
  if (createRedactor(secrets)(text) !== text) throw new SecretInFactError(where);
}

export interface ProposeFact {
  kind: FactKind; accountRole: string | null; key: string; value: unknown; note?: string | null;
  sourceRunId?: string | null;
}

export class Facts {
  readonly #db: Db;
  readonly #secrets: readonly string[];

  constructor(db: Db, secrets: readonly string[] = []) {
    this.#db = db;
    this.#secrets = secrets;
  }

  get(id: string): FactRow | undefined {
    return this.#db.get<FactRow>('SELECT * FROM facts WHERE id = :id', { id });
  }

  list(q: { status?: FactStatus; role?: string | null; kind?: FactKind } = {}): FactRow[] {
    const where: string[] = [];
    if (q.status) where.push('status = :status');
    if (q.kind) where.push('kind = :kind');
    if (q.role !== undefined) where.push(q.role === null ? 'account_role IS NULL' : 'account_role = :role');
    return this.#db.all<FactRow>(`SELECT * FROM facts ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at, id`, { status: q.status, kind: q.kind, role: q.role ?? undefined });
  }

  /** Active facts for an account role: the role's own plus those that apply to every role. */
  active(role: string | null, kinds?: readonly FactKind[]): FactRow[] {
    const rows = this.#db.all<FactRow>(`SELECT * FROM facts WHERE status = 'active'
      AND (account_role IS NULL ${role ? 'OR account_role = :role' : ''}) ORDER BY kind, key, id`, { role: role ?? undefined });
    return kinds ? rows.filter((r) => kinds.includes(r.kind)) : rows;
  }

  activeOne(kind: FactKind, role: string | null, key: string): FactRow | undefined {
    return this.#db.get<FactRow>(`SELECT * FROM facts WHERE status = 'active' AND kind = :kind
      AND IFNULL(account_role, '') = :role AND key = :key`, { kind, role: role ?? '', key });
  }

  propose(f: ProposeFact): FactRow {
    const value = JSON.stringify(f.value);
    assertNoSecret(this.#secrets, value, `fact ${f.kind} ${f.key}`);
    if (f.note) assertNoSecret(this.#secrets, f.note, `fact ${f.kind} ${f.key}`);
    const id = ulid();
    this.#db.run(`INSERT INTO facts (id, kind, account_role, key, value, note, status, source_run_id, created_at)
      VALUES (:id, :kind, :role, :key, :value, :note, 'proposed', :run, :at)`, {
      id, kind: f.kind, role: f.accountRole, key: f.key, value, note: f.note ?? null, run: f.sourceRunId ?? null, at: iso(),
    });
    return this.get(id)!;
  }

  /** Records the outcome of code's verification. A passing check sets verified_at. */
  recordVerification(id: string, passed: boolean, detail: string): void {
    assertNoSecret(this.#secrets, detail, 'a verification detail');
    this.#db.run('UPDATE facts SET verified_at = :at, verify_detail = :detail WHERE id = :id',
      { id, at: passed ? iso() : null, detail: `${passed ? 'verified' : 'not verified'}: ${detail}` });
  }

  /**
   * Makes a proposed fact active, superseding the active one with the same kind, role and key.
   * `reviewer` marks a human approval. Returns the superseded fact, if any.
   */
  activate(id: string, actor: string, reviewer?: string): FactRow | undefined {
    return this.#db.tx(() => {
      const f = this.get(id);
      if (!f) throw new Error(`no fact ${id}`);
      if (f.status !== 'proposed') throw new Error(`fact ${id} is ${f.status}, not proposed`);
      const old = this.activeOne(f.kind, f.account_role, f.key);
      if (old) {
        this.#db.run("UPDATE facts SET status = 'superseded' WHERE id = :id", { id: old.id });
        this.#db.repos.audit.insert({ actor, action: 'fact.superseded', subject: old.id, detail: { by: id, kind: f.kind, key: f.key, role: f.account_role } });
      }
      this.#db.run(`UPDATE facts SET status = 'active'${reviewer ? ', reviewed_by = :by, reviewed_at = :at' : ''} WHERE id = :id`,
        { id, by: reviewer, at: reviewer ? iso() : undefined });
      this.#db.repos.audit.insert({ actor, action: 'fact.activated', subject: id,
        detail: { kind: f.kind, key: f.key, role: f.account_role, replaces: old?.id ?? null, reviewed: Boolean(reviewer) } });
      return old;
    });
  }

  reject(id: string, actor: string, reason: string): void {
    this.#db.tx(() => {
      const f = this.get(id);
      if (!f) throw new Error(`no fact ${id}`);
      this.#db.run("UPDATE facts SET status = 'rejected', reviewed_by = :by, reviewed_at = :at WHERE id = :id",
        { id, by: actor, at: iso() });
      this.#db.repos.audit.insert({ actor, action: 'fact.rejected', subject: id, detail: { kind: f.kind, key: f.key, reason } });
    });
  }

  /** A reviewer's edit of a fact's value or note (redaction-checked). */
  edit(id: string, actor: string, e: { value?: unknown; note?: string | null }): FactRow {
    const f = this.get(id);
    if (!f) throw new Error(`no fact ${id}`);
    const value = e.value === undefined ? f.value : JSON.stringify(e.value);
    const note = e.note === undefined ? f.note : e.note;
    assertNoSecret(this.#secrets, value, `fact ${f.kind} ${f.key}`);
    if (note) assertNoSecret(this.#secrets, note, `fact ${f.kind} ${f.key}`);
    this.#db.run('UPDATE facts SET value = :value, note = :note, reviewed_by = :by, reviewed_at = :at WHERE id = :id',
      { id, value, note, by: actor, at: iso() });
    this.#db.repos.audit.insert({ actor, action: 'fact.edited', subject: id, detail: { kind: f.kind, key: f.key } });
    return this.get(id)!;
  }

  /** Code's own addition to a fact's value during verification (e.g. where a check was seen). Not a review. */
  amend(id: string, value: unknown): void {
    const v = JSON.stringify(value);
    assertNoSecret(this.#secrets, v, 'a fact');
    this.#db.run('UPDATE facts SET value = :v WHERE id = :id', { id, v });
  }

  /** Marks the latest scout notes reviewed (front matter reviewed_by/at). */
  markReviewed(role: string | null, actor: string): void {
    this.#db.run(`UPDATE facts SET reviewed_by = :by, reviewed_at = :at WHERE status = 'active' AND reviewed_at IS NULL
      AND IFNULL(account_role, '') = :role`, { by: actor, at: iso(), role: role ?? '' });
  }
}

export function parseFactValue<T = unknown>(f: Pick<FactRow, 'value'>): T {
  return JSON.parse(f.value) as T;
}
