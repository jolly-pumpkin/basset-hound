// M4 metrics: windowed queries match the views; guard auto-pauses a mode below the precision
// threshold only with at least 20 verdicts, and only on crawl_ui (AI) findings.
import { afterEach, describe, expect, it } from 'vitest';
import { Board, formatMetrics, metrics, parseSince, precisionPause, runGuard, type CoreContext } from '../src/index.ts';
import { classifyActor, seedFinding, testContext } from './helpers.ts';

function verdicts(ctx: CoreContext, mode: string, accepted: number, rejected: number, role = 'crawl_ui') {
  const board = new Board(ctx.db);
  const actor = classifyActor(ctx);
  for (let i = 0; i < accepted + rejected; i++) {
    const t = board.create({ title: 't', surface: 'ui', primaryFindingId: seedFinding(ctx, { mode, role }) }, actor);
    board.transition(t.id, 'triage', actor);
    if (i < accepted) board.decide(t.id, 'approve', { actor: 'human:alice' });
    else board.decide(t.id, 'reject', { actor: 'human:alice', reason: 'false positive' });
  }
}

describe('metrics', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('at 14 days the windowed queries equal v_precision and v_duplicate_rate', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    verdicts(ctx, 'functional', 3, 1);
    verdicts(ctx, 'visual', 1, 2);
    const m = metrics(ctx.db, 14);
    expect(m.precision).toEqual(ctx.db.all('SELECT * FROM v_precision ORDER BY role, mode'));
    expect(m.duplicate_rate).toEqual(ctx.db.get('SELECT * FROM v_duplicate_rate'));
    expect(m.precision.find((p) => p.mode === 'functional')).toMatchObject({ accepted: 3, rejected: 1, precision: 0.75 });
    // Verdicts older than the window drop out.
    ctx.db.run("UPDATE verdicts SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-20 days')");
    expect(metrics(ctx.db, 14).precision).toEqual([]);
    expect(metrics(ctx.db, 30).precision).toHaveLength(2);
    expect(formatMetrics(metrics(ctx.db, 30))).toMatch(/crawl_ui \/ functional: 75\.0%/);
  });

  it('parses --since', () => {
    expect(parseSince(undefined)).toBe(14);
    expect(parseSince('30d')).toBe(30);
    expect(() => parseSince('2w')).toThrow(/14d/);
  });

  it('guard pauses a crawl_ui mode below the threshold with 20 verdicts, not with 19', () => {
    const ctx = testContext(); cleanups.push(ctx.cleanup);
    verdicts(ctx, 'visual', 4, 15);                     // 19 verdicts, precision 0.21
    expect(precisionPause(ctx.db, ctx.controls, 0.5, 'job:g')).toEqual([]);
    verdicts(ctx, 'visual', 0, 1);                      // 20 verdicts, precision 0.2
    verdicts(ctx, 'functional', 15, 5);                 // 20 verdicts, precision 0.75: stays on
    verdicts(ctx, 'invite-teammate', 0, 25, 'probe.timing');   // probes are not a crawler mode
    expect(runGuard(ctx, 'job:g').paused).toEqual(['visual']);
    expect(ctx.controls.pauseState().modes).toEqual(['visual']);
    expect(ctx.db.repos.audit.list().find((a) => a.action === 'guard.precision_pause')).toMatchObject({ subject: 'visual', actor: 'job:g' });
    expect(runGuard(ctx, 'job:g').paused).toEqual([]);  // already paused
  });
});
