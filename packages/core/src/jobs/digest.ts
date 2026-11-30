// digest (technical design, "Jobs"): a daily summary, plus the weekly flaky digest, posted through
// the notifier. The weekly part is added when none was posted in the last 7 days (design addendum 44).
import { creationPaused } from '../accounts/provision.ts';
import { ProvisionedAccounts } from '../accounts/store.ts';
import { iso } from '../clock.ts';
import { spendToday } from '../metrics.ts';
import { notify } from '../notifier.ts';
import type { CoreContext, JobHandler } from './types.ts';

export const DIGEST_KEYS = { lastDaily: 'digest:last_daily', lastWeekly: 'digest:last_weekly' } as const;

export interface Digest { text: string; weekly: boolean }

const count = (ctx: CoreContext, sql: string, p: Record<string, string> = {}) => ctx.db.get<{ n: number }>(sql, p)?.n ?? 0;

/** Created accounts a person must clean up by hand (design addendum 49). Nothing when account creation is off. */
function accountLines(ctx: CoreContext): string[] {
  if (!ctx.config.target.account_creation.enabled) return [];
  const rows = new ProvisionedAccounts(ctx.db).list({ status: ['orphaned', 'retire_failed'] });
  const paused = creationPaused(ctx);
  return [
    `Created accounts to clean up by hand: ${rows.length ? rows.slice(0, 10).map((r) => `${r.id} (${r.role}, ${r.status}, label ${r.label})`).join('; ') + (rows.length > 10 ? '; ...' : '') : 'none'}`,
    ...(paused ? [`Account creation paused: ${paused.reason} (basset accounts resume)`] : []),
  ];
}

export function buildDigest(ctx: CoreContext, now = ctx.clock.now()): Digest {
  const since = ctx.db.repos.settings.get<string>(DIGEST_KEYS.lastDaily) ?? iso(new Date(now.getTime() - 24 * 3600_000));
  const newTickets = ctx.db.all<{ id: string; title: string; state: string }>(
    'SELECT id, title, state FROM tickets WHERE created_at > :since ORDER BY created_at', { since });
  const triage = count(ctx, "SELECT COUNT(*) AS n FROM tickets WHERE state = 'triage'");
  const needsHuman = count(ctx, "SELECT COUNT(*) AS n FROM tickets WHERE state = 'needs_human'");
  const ready = count(ctx, "SELECT COUNT(*) AS n FROM prs WHERE state = 'ready'");
  const merged = count(ctx, 'SELECT COUNT(*) AS n FROM prs WHERE merged_at > :since', { since });
  const regressions = count(ctx, 'SELECT COUNT(*) AS n FROM tickets WHERE regression_of IS NOT NULL AND created_at > :since', { since });
  const facts = ctx.db.all<{ action: string; detail: string | null }>(
    "SELECT action, detail FROM audit_log WHERE action IN ('fact.activated', 'fact.superseded') AND at > :since ORDER BY id", { since });
  const p = ctx.controls.pauseState();
  const paused = [p.all ? (p.spend_day ? `all work (spend cap, ${p.spend_day})` : 'all work') : '', ...p.kinds.map((k) => `kind ${k}`),
    ...p.modes.map((m) => `mode ${m}`), ...(p.account_roles ?? []).map((r) => `role ${r}`)].filter(Boolean);
  const spend = spendToday(ctx.db, ctx.config.schedule.tz, now);
  const lines = [
    `Basset daily digest (${ctx.config.name})`,
    `New tickets: ${newTickets.length}${newTickets.length ? ` (${newTickets.slice(0, 10).map((t) => `${t.id} ${t.title} [${t.state}]`).join('; ')}${newTickets.length > 10 ? '; ...' : ''})` : ''}`,
    `Waiting for people: ${triage} in triage, ${needsHuman} need a human, ${ready} PR(s) ready for review`,
    `Merged since the last digest: ${merged}${regressions ? `; ${regressions} still present after merge (new tickets)` : ''}`,
    `Spend today: $${spend.toFixed(2)} of $${ctx.config.limits.daily_spend_usd.toFixed(2)}`,
    `Paused: ${paused.length ? paused.join(', ') : 'nothing'}`,
    ...accountLines(ctx),
    `Scout facts changed: ${facts.length ? facts.map((f) => { const d = f.detail ? JSON.parse(f.detail) as { kind?: string; key?: string; role?: string } : {}; return `${f.action === 'fact.activated' ? '+' : '-'}${d.kind ?? ''} ${d.key ?? ''}${d.role ? ` (${d.role})` : ''}`; }).join(', ') : 'none'}`,
  ];
  const lastWeekly = ctx.db.repos.settings.get<string>(DIGEST_KEYS.lastWeekly);
  const weekly = !lastWeekly || now.getTime() - Date.parse(lastWeekly) >= 7 * 24 * 3600_000;
  if (weekly) {
    const weekAgo = iso(new Date(now.getTime() - 7 * 24 * 3600_000));
    const flaky = ctx.db.all<{ fingerprint: string | null; title: string; kind: string; n: number; present: number; total: number; ticket: string | null }>(`
      SELECT fingerprint, MAX(title) AS title, MAX(kind) AS kind, COUNT(*) AS n, SUM(replays_present) AS present, SUM(replays_total) AS total,
        MAX(ticket_id) AS ticket
      FROM findings WHERE confidence_label = 'flaky' AND created_at > :weekAgo GROUP BY IFNULL(fingerprint, id) ORDER BY n DESC LIMIT 20`, { weekAgo });
    lines.push('', `Weekly flaky digest: ${flaky.length} flaky finding group(s) in 7 days`,
      ...flaky.map((f) => `- ${f.title} (${f.kind}): seen ${f.n}x, present in ${f.present}/${f.total} replays${f.ticket ? `, ticket ${f.ticket}` : ''}`));
  }
  return { text: lines.join('\n'), weekly };
}

export const digestHandler: JobHandler = {
  kind: 'digest',
  implemented: true,
  async handle(_job, ctx) {
    const now = ctx.clock.now();
    const d = buildDigest(ctx, now);
    const ok = await notify(ctx, { level: 'info', text: d.text, link: `http://127.0.0.1:${ctx.config.review_ui.port}/` }, ctx.actor);
    if (ok) {
      ctx.db.repos.settings.set(DIGEST_KEYS.lastDaily, iso(now));
      if (d.weekly) ctx.db.repos.settings.set(DIGEST_KEYS.lastWeekly, iso(now));
    }
    return { outcome: 'done', summary: `daily digest${d.weekly ? ' and weekly flaky digest' : ''} ${ok ? 'posted' : 'not posted (notifier failed)'}` };
  },
};
