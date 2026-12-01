// The only module allowed to touch runtime-specific APIs (bun:sqlite vs node:sqlite).
// Everything else in Basset stays Node-compatible, so falling back to Node LTS is a
// runtime swap, not a rewrite.
import { createRequire } from 'node:module';

export const isBun = typeof (process.versions as Record<string, string | undefined>).bun === 'string';
export const runtimeName = isBun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`;

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlParams = Record<string, SqlValue | boolean | undefined>;

export interface SqlStatement {
  run(params?: SqlParams): { changes: number };
  get<T = Record<string, unknown>>(params?: SqlParams): T | undefined;
  all<T = Record<string, unknown>>(params?: SqlParams): T[];
}

export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close(): void;
  readonly path: string;
}

const require = createRequire(import.meta.url);

/**
 * Normalizes named parameters: strips :/@/$ prefixes, maps booleans to 0/1 and undefined to null.
 * Keys the statement does not reference are dropped, so optional filters can share one params object.
 */
function bind(sql: string, params: SqlParams | undefined): Record<string, SqlValue> {
  const out: Record<string, SqlValue> = {};
  if (!params) return out;
  const used = new Set(Array.from(sql.matchAll(/[:@$]([A-Za-z_][A-Za-z0-9_]*)/g), (m) => m[1]));
  for (const [k, v] of Object.entries(params)) {
    const key = k.replace(/^[:@$]/, '');
    if (!used.has(key)) continue;
    out[key] = v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v;
  }
  return out;
}

/** Opens (and by default creates) a SQLite file; `readonly` neither creates nor writes it. */
export function openSqlite(path: string, opts: { readonly?: boolean } = {}): SqlDatabase {
  if (isBun) {
    const { Database } = require('bun:sqlite') as typeof import('bun:sqlite');
    const db = opts.readonly ? new Database(path, { readonly: true, strict: true }) : new Database(path, { create: true, strict: true });
    return {
      path,
      exec: (sql) => { db.exec(sql); },
      prepare(sql) {
        const st = db.query(sql);
        return {
          run: (p) => { const r = st.run(bind(sql, p) as never); return { changes: Number(r.changes) }; },
          get: <T>(p?: SqlParams) => (st.get(bind(sql, p) as never) ?? undefined) as T | undefined,
          all: <T>(p?: SqlParams) => st.all(bind(sql, p) as never) as T[],
        };
      },
      close: () => db.close(),
    };
  }
  // node:sqlite (Node 22.13+). Loaded lazily so Bun never resolves it.
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(p: Record<string, SqlValue>): { changes: number | bigint };
        get(p: Record<string, SqlValue>): unknown;
        all(p: Record<string, SqlValue>): unknown[];
      };
      close(): void;
    };
  };
  const db = opts.readonly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
  return {
    path,
    exec: (sql) => db.exec(sql),
    prepare(sql) {
      const st = db.prepare(sql);
      return {
        run: (p) => ({ changes: Number(st.run(bind(sql, p)).changes) }),
        get: <T>(p?: SqlParams) => (st.get(bind(sql, p)) ?? undefined) as T | undefined,
        all: <T>(p?: SqlParams) => st.all(bind(sql, p)) as T[],
      };
    },
    close: () => db.close(),
  };
}
