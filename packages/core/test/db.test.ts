import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { Board, listMigrations, openDb } from '../src/index.ts';
import { seedFinding, testContext, tmpDir } from './helpers.ts';

describe('db and migrations', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('applies 0001 and 0002 in order, once, with WAL and foreign keys on', () => {
    const { dir, cleanup } = tmpDir(); cleanups.push(cleanup);
    const db = openDb(join(dir, 'basset.db'), { migrate: false });
    expect(db.migrate()).toEqual([1, 2]);
    expect(db.migrate()).toEqual([]);
    expect(db.appliedVersions()).toEqual(listMigrations().map((m) => m.version));
    expect(db.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode).toBe('wal');
    expect(db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys).toBe(1);
    const views = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'view'").map((r) => r.name);
    expect(views).toEqual(expect.arrayContaining(['v_precision', 'v_duplicate_rate', 'v_fixer_yield',
      'v_cost_per_accepted_bug', 'v_cost_per_merged_pr', 'v_human_load', 'v_coverage']));
    db.close();
  });

  it('audit_log is append-only: UPDATE and DELETE are rejected', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    ctx.db.repos.audit.insert({ actor: 'human:test', action: 'settings.pause' });
    expect(() => ctx.db.run("UPDATE audit_log SET action = 'x'")).toThrow(/append-only/);
    expect(() => ctx.db.run('DELETE FROM audit_log')).toThrow(/append-only/);
    expect(ctx.db.repos.audit.list()).toHaveLength(1);
    expect(Object.keys(ctx.db.repos.audit)).toEqual(['insert', 'list']);
  });

  it('metric views return correct numbers on a seeded dataset', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const board = new Board(ctx.db);
    const mk = (mode: string) => {
      const t = board.create({ title: 't', surface: 'ui', primaryFindingId: seedFinding(ctx, { mode }) }, 'job:classify');
      board.transition(t.id, 'triage', 'job:classify');
      return t.id;
    };
    const a = [mk('functional'), mk('functional'), mk('functional'), mk('visual')];
    board.decide(a[0]!, 'approve', { actor: 'human:alice' });
    board.decide(a[1]!, 'approve', { actor: 'human:alice' });
    board.decide(a[2]!, 'reject', { actor: 'human:alice', reason: 'false positive' });
    board.decide(a[3]!, 'dup', { actor: 'human:alice', duplicateOf: a[0]! });

    const p = ctx.db.all<{ mode: string; accepted: number; rejected: number; precision: number | null }>(
      'SELECT mode, accepted, rejected, precision FROM v_precision ORDER BY mode');
    expect(p).toEqual([
      { mode: 'functional', accepted: 2, rejected: 1, precision: 2 / 3 },
      { mode: 'visual', accepted: 0, rejected: 0, precision: null },
    ]);
    const d = ctx.db.get<{ duplicates: number; verdicts: number; duplicate_rate: number }>('SELECT * FROM v_duplicate_rate');
    expect(d).toEqual({ duplicates: 1, verdicts: 4, duplicate_rate: 0.25 });
    const h = ctx.db.get<{ in_triage: number; needs_human: number; prs_ready: number }>(
      'SELECT in_triage, needs_human, prs_ready FROM v_human_load');
    expect(h).toEqual({ in_triage: 0, needs_human: 0, prs_ready: 0 });

    const now = new Date().toISOString();
    const old = new Date(Date.now() - 10 * 864e5).toISOString();
    for (const [i, [status, visited]] of ([['active', now], ['active', old], ['pinned', now], ['excluded', now]] as const).entries()) {
      ctx.db.run(`INSERT INTO routes (id, path_template, source, status, last_visited_at, created_at)
        VALUES (:id, :p, 'seed', :s, :v, :at)`, { id: `r${i}`, p: `/r${i}`, s: status, v: visited, at: now });
    }
    const c = ctx.db.get<{ visited: number; routes: number; coverage: number }>('SELECT * FROM v_coverage');
    expect(c).toEqual({ visited: 2, routes: 3, coverage: 2 / 3 });

    const y = ctx.db.get<{ attempted: number; merged: number; yield: number | null }>(
      'SELECT attempted, merged, yield FROM v_fixer_yield');
    expect(y).toEqual({ attempted: 0, merged: 0, yield: null });
  });
});
