// core/metrics (technical design, "Modules"): the metric views and the guard's auto-pause.
// Precision and duplicate rate take a window (basset metrics --since); at 14 days they are exactly
// the v_precision and v_duplicate_rate views (a test holds them equal). The other numbers are the
// views as designed: fixer yield and cost all-time, human load now, coverage over 7 days.
import type { Controls } from './control.ts';
import type { Db } from './db/index.ts';
import { UserError } from './errors.ts';

export interface PrecisionRow { role: string; mode: string | null; accepted: number; rejected: number; verdicts: number; precision: number | null }

export interface Metrics {
  window_days: number;
  precision: PrecisionRow[];
  duplicate_rate: { duplicates: number; verdicts: number; duplicate_rate: number | null };
  fixer_yield: { attempted: number; merged: number; yield: number | null; refused: number; refusals_by_code: Record<string, number> };
  cost_per_accepted_bug: { harness: string | null; cost_usd: number; accepted: number; cost_per_accepted_bug: number | null }[];
  cost_per_merged_pr: { harness: string | null; cost_usd: number; merged: number; cost_per_merged_pr: number | null }[];
  human_load: { in_triage: number; needs_human: number; prs_ready: number; median_hours_to_decision: number | null };
  coverage: { visited: number; routes: number; coverage: number | null };
}

export function parseSince(s: string | undefined): number {
  if (!s) return 14;
  const m = /^(\d+)d$/.exec(s.trim());
  if (!m || Number(m[1]) < 1) throw new UserError(`--since must look like 14d (got '${s}')`);
  return Number(m[1]);
}

const windowStart = (days: number) => `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${Math.floor(days)} days')`;

export function precision(db: Db, days = 14): PrecisionRow[] {
  return db.all<PrecisionRow>(`
    SELECT r.role AS role, r.mode AS mode,
      SUM(lv.verdict = 'accepted') AS accepted, SUM(lv.verdict = 'rejected') AS rejected,
      SUM(lv.verdict IN ('accepted', 'rejected')) AS verdicts,
      CAST(SUM(lv.verdict = 'accepted') AS REAL) / NULLIF(SUM(lv.verdict IN ('accepted', 'rejected')), 0) AS precision
    FROM v_latest_verdicts lv
    JOIN tickets t ON t.id = lv.ticket_id JOIN findings f ON f.id = t.primary_finding_id JOIN runs r ON r.id = f.run_id
    WHERE lv.created_at >= ${windowStart(days)}
    GROUP BY r.role, r.mode ORDER BY r.role, r.mode`);
}

export function duplicateRate(db: Db, days = 14): Metrics['duplicate_rate'] {
  return db.get<Metrics['duplicate_rate']>(`
    SELECT COALESCE(SUM(lv.verdict = 'duplicate'), 0) AS duplicates, COUNT(*) AS verdicts,
      CAST(SUM(lv.verdict = 'duplicate') AS REAL) / NULLIF(COUNT(*), 0) AS duplicate_rate
    FROM v_latest_verdicts lv WHERE lv.created_at >= ${windowStart(days)}`)!;
}

export function metrics(db: Db, days = 14): Metrics {
  const fy = db.get<Omit<Metrics['fixer_yield'], 'refusals_by_code'> & { refusals_by_code: string | null }>('SELECT * FROM v_fixer_yield')!;
  return {
    window_days: days,
    precision: precision(db, days),
    duplicate_rate: duplicateRate(db, days),
    fixer_yield: { ...fy, refusals_by_code: fy.refusals_by_code ? JSON.parse(fy.refusals_by_code) as Record<string, number> : {} },
    cost_per_accepted_bug: db.all('SELECT * FROM v_cost_per_accepted_bug ORDER BY harness'),
    cost_per_merged_pr: db.all('SELECT * FROM v_cost_per_merged_pr ORDER BY harness'),
    human_load: db.get('SELECT * FROM v_human_load')!,
    coverage: db.get('SELECT * FROM v_coverage')!,
  };
}

/** Verdicts a mode needs before guard may pause it (technical design: "min 20 verdicts"). */
export const PRECISION_MIN_VERDICTS = 20;

/**
 * guard's auto-pause (design addendum 18): a crawler mode whose AI findings (primary findings from
 * crawl_ui runs in that mode) have precision below limits.precision_pause_below over 14 days, with
 * at least 20 accepted-or-rejected verdicts, is paused. Returns the modes paused now.
 */
export function precisionPause(db: Db, controls: Controls, threshold: number, actor: string): { mode: string; precision: number; verdicts: number }[] {
  const paused = new Set(controls.pauseState().modes);
  const out: { mode: string; precision: number; verdicts: number }[] = [];
  for (const r of db.all<PrecisionRow>("SELECT * FROM v_precision WHERE role = 'crawl_ui' AND mode IS NOT NULL")) {
    if (r.verdicts < PRECISION_MIN_VERDICTS || r.precision === null || r.precision >= threshold || paused.has(r.mode!)) continue;
    controls.pause({ mode: r.mode! }, actor);
    db.repos.audit.insert({ actor, action: 'guard.precision_pause', subject: r.mode,
      detail: { precision: r.precision, verdicts: r.verdicts, threshold, window_days: 14 } });
    out.push({ mode: r.mode!, precision: r.precision, verdicts: r.verdicts });
  }
  return out;
}

/** Plain-text report for basset metrics. */
export function formatMetrics(m: Metrics): string {
  const pct = (x: number | null) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
  const usd = (x: number | null) => (x === null ? 'n/a' : `$${x.toFixed(2)}`);
  const lines = [`Metrics (precision and duplicate rate over ${m.window_days} days)`, '', 'Precision by crawler role and mode:'];
  if (!m.precision.length) lines.push('  (no accepted or rejected verdicts yet)');
  for (const p of m.precision) lines.push(`  ${p.role}${p.mode ? ` / ${p.mode}` : ''}: ${pct(p.precision)} (${p.accepted} accepted, ${p.rejected} rejected)`);
  lines.push('', `Duplicate rate: ${pct(m.duplicate_rate.duplicate_rate)} (${m.duplicate_rate.duplicates} of ${m.duplicate_rate.verdicts} verdicts)`);
  const codes = Object.entries(m.fixer_yield.refusals_by_code).map(([c, n]) => `${c} ${n}`).join(', ');
  lines.push(`Fixer yield: ${pct(m.fixer_yield.yield)} (${m.fixer_yield.merged} merged of ${m.fixer_yield.attempted} attempted; ${m.fixer_yield.refused} refused${codes ? `: ${codes}` : ''})`);
  lines.push('', 'Cost per accepted bug:');
  if (!m.cost_per_accepted_bug.length) lines.push('  (none)');
  for (const c of m.cost_per_accepted_bug) lines.push(`  ${c.harness ?? 'none'}: ${usd(c.cost_per_accepted_bug)} (${usd(c.cost_usd)} for ${c.accepted})`);
  lines.push('Cost per merged PR:');
  if (!m.cost_per_merged_pr.length) lines.push('  (none)');
  for (const c of m.cost_per_merged_pr) lines.push(`  ${c.harness ?? 'none'}: ${usd(c.cost_per_merged_pr)} (${usd(c.cost_usd)} for ${c.merged})`);
  const h = m.human_load;
  lines.push('', `Human load: ${h.in_triage} in triage, ${h.needs_human} need a human, ${h.prs_ready} PRs ready; median ${
    h.median_hours_to_decision === null ? 'n/a' : `${h.median_hours_to_decision.toFixed(1)} h`} to decision`);
  lines.push(`Coverage: ${pct(m.coverage.coverage)} (${m.coverage.visited} of ${m.coverage.routes} routes visited in 7 days)`);
  return lines.join('\n');
}

/** The local calendar day (YYYY-MM-DD) of an instant in a time zone (schedule.tz). */
export function localDay(at: Date, tz: string): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}

/** Spend so far today (local midnight in `tz`): the sum of runs.cost_usd for runs started today. */
export function spendToday(db: Db, tz: string, now: Date = new Date()): number {
  const today = localDay(now, tz);
  const since = new Date(now.getTime() - 50 * 3600_000).toISOString();
  return db.all<{ started_at: string; cost_usd: number }>('SELECT started_at, cost_usd FROM runs WHERE cost_usd IS NOT NULL AND started_at >= :since', { since })
    .filter((r) => localDay(new Date(r.started_at), tz) === today)
    .reduce((s, r) => s + r.cost_usd, 0);
}
