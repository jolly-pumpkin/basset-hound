import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { Board, listMigrations, openDb } from '../src/index.ts';
import { classifyActor, seedFinding, testContext, tmpDir } from './helpers.ts';

describe('db and migrations', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('applies every migration in order, once, with WAL and foreign keys on', () => {
    const { dir, cleanup } = tmpDir(); cleanups.push(cleanup);
    const db = openDb(join(dir, 'basset.db'), { migrate: false });
    expect(db.migrate()).toEqual(listMigrations().map((m) => m.version));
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
    const actor = classifyActor(ctx);
    const mk = (mode: string) => {
      const t = board.create({ title: 't', surface: 'ui', primaryFindingId: seedFinding(ctx, { mode }) }, actor);
      board.transition(t.id, 'triage', actor);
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

  it('0003: cost per accepted bug counts signal and probe tickets; coverage is 0 before any visit', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    const board = new Board(ctx.db);
    const actor = classifyActor(ctx);
    expect(ctx.db.get('SELECT visited, routes, coverage FROM v_coverage')).toEqual({ visited: 0, routes: 0, coverage: null });
    // One crawl.ui job: a crawl_ui model run (harness fake, $0.40) and the browser run (no harness) holding a signal finding.
    const { job } = ctx.queue.enqueue({ kind: 'crawl.ui', dedupeKey: 'j1', createdBy: 'test' });
    const model = ctx.db.repos.runs.start({ jobId: job.id, role: 'crawl_ui', harness: 'fake', mode: 'console' });
    ctx.db.repos.runs.finish(model, { outcome: 'done', cost_usd: 0.4 });
    const browserRun = ctx.db.repos.runs.start({ jobId: job.id, role: 'crawl.ui.browser', mode: 'console' });
    const mkFinding = (run: string) => ctx.db.repos.findings.insert({ runId: run, routeId: null, surface: 'ui', source: 'signal',
      kind: 'console_error', title: 't', expected: null, observed: 'o', reproSteps: [], severity: null, modelConfidence: null,
      fingerprint: null, evidenceIds: ['e'] });
    const fSignal = mkFinding(browserRun);
    // A probe.timing job: no model at all.
    const { job: pj } = ctx.queue.enqueue({ kind: 'probe.timing', dedupeKey: 'p1', createdBy: 'test' });
    const fProbe = mkFinding(ctx.db.repos.runs.start({ jobId: pj.id, role: 'probe.timing', mode: 'invite' }));
    for (const f of [fSignal, fProbe]) {
      const t = board.create({ title: 't', surface: 'ui', primaryFindingId: f }, actor);
      board.transition(t.id, 'triage', actor);
      board.decide(t.id, 'approve', { actor: 'human:alice' });
    }
    const rows = ctx.db.all('SELECT harness, cost_usd, accepted, cost_per_accepted_bug FROM v_cost_per_accepted_bug ORDER BY harness');
    expect(rows).toEqual([
      { harness: 'fake', cost_usd: 0.4, accepted: 1, cost_per_accepted_bug: 0.4 },
      { harness: 'none', cost_usd: 0, accepted: 1, cost_per_accepted_bug: 0 },
    ]);
  });
});
