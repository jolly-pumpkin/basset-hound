// Opens basset.db, applies numbered migrations, and exposes typed repositories.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { iso } from '../clock.ts';
import { openSqlite, type SqlDatabase, type SqlParams } from '../runtime.ts';
import { createRepos, type Repos } from './repos.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

export interface Migration { version: number; name: string; sql: string }

export function listMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
    .map((f) => ({ version: Number(f.slice(0, 4)), name: f, sql: readFileSync(dir + f, 'utf8') }));
}

export class Db {
  readonly sql: SqlDatabase;
  readonly repos: Repos;

  readonly readonly: boolean;

  constructor(path: string, opts: { readonly?: boolean } = {}) {
    this.readonly = opts.readonly ?? false;
    this.sql = openSqlite(path, { readonly: this.readonly });
    // busy_timeout first: switching journal_mode itself needs a lock other processes may hold.
    this.sql.exec('PRAGMA busy_timeout = 5000');
    if (this.readonly) { this.repos = createRepos(this); return; }
    this.sql.exec('PRAGMA journal_mode = WAL');
    this.sql.exec('PRAGMA foreign_keys = ON');
    this.sql.exec('PRAGMA synchronous = NORMAL');   // safe with WAL; commits stay short under contention
    this.repos = createRepos(this);
  }

  get path(): string { return this.sql.path; }

  run(sql: string, params?: SqlParams): { changes: number } { return this.sql.prepare(sql).run(params); }
  get<T>(sql: string, params?: SqlParams): T | undefined { return this.sql.prepare(sql).get<T>(params); }
  all<T>(sql: string, params?: SqlParams): T[] { return this.sql.prepare(sql).all<T>(params); }

  #depth = 0;

  /** Runs fn inside BEGIN IMMEDIATE ... COMMIT (ROLLBACK on throw). Nested calls use savepoints. */
  tx<T>(fn: () => T): T {
    const depth = this.#depth;
    this.sql.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT sp${depth}`);
    this.#depth++;
    try {
      const out = fn();
      this.sql.exec(depth === 0 ? 'COMMIT' : `RELEASE sp${depth}`);
      return out;
    } catch (err) {
      this.sql.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO sp${depth}; RELEASE sp${depth}`);
      throw err;
    } finally {
      this.#depth--;
    }
  }

  appliedVersions(): number[] {
    const exists = this.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
    if (!exists?.n) return [];
    return this.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version')
      .map((r) => r.version);
  }

  /** Applies pending migrations in order; returns the versions applied. */
  migrate(migrations: Migration[] = listMigrations()): number[] {
    const applied = new Set(this.appliedVersions());
    const done: number[] = [];
    for (const m of migrations) {
      if (applied.has(m.version)) continue;
      this.tx(() => {
        this.sql.exec(m.sql);
        this.run('INSERT INTO schema_migrations (version, applied_at) VALUES (:v, :at)', { v: m.version, at: iso() });
      });
      done.push(m.version);
    }
    return done;
  }

  close(): void { this.sql.close(); }
}

export function openDb(path: string, opts: { migrate?: boolean } = {}): Db {
  const db = new Db(path);
  if (opts.migrate !== false) db.migrate();
  return db;
}

/** Opens an existing basset.db read-only (no file is created, nothing migrates); null when it does not exist. */
export function openDbReadOnly(path: string): Db | null {
  if (path !== ':memory:' && !existsSync(path)) return null;
  return new Db(path, { readonly: true });
}

export type { Repos } from './repos.ts';
export * from './rows.ts';
