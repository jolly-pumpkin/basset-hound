// guard (technical design, "Jobs"): requeue expired leases; auto-pause crawler modes under
// precision_pause_below (min 20 verdicts; design addendum 18); pause all work when
// limits.daily_spend_usd is hit (and lift that pause on the next local day); alert on stuck tickets;
// and enqueue scout.refresh on its triggers.
import type { CoreContext, JobHandler } from './types.ts';
import { deadJobHook } from './hooks.ts';
import { localDay, precisionPause, spendToday } from '../metrics.ts';
import { notify } from '../notifier.ts';
import { enqueueScoutRefresh } from '../scout/triggers.ts';

export interface SpendCheck { usd: number; cap: number; paused: boolean; lifted: boolean }

/**
 * The daily spend cap: when today's spend (local day in schedule.tz) reaches limits.daily_spend_usd,
 * all work pauses. guard lifts only its own spend pause, and only on a later day (design addendum 42).
 * A cap of 0 turns the check off.
 */
export function checkSpend(ctx: CoreContext, actor = 'scheduler'): SpendCheck {
  const now = ctx.clock.now();
  const tz = ctx.config.schedule.tz;
  const cap = ctx.config.limits.daily_spend_usd;
  const usd = spendToday(ctx.db, tz, now);
  const today = localDay(now, tz);
  const lifted = ctx.controls.liftSpendPause(today, actor);
  let paused = false;
  if (cap > 0 && usd >= cap) {
    const before = ctx.controls.pauseState();
    if (!before.all) {
      ctx.controls.pauseForSpend(today, actor, { usd: Number(usd.toFixed(4)), cap, day: today });
      paused = true;
    }
  }
  return { usd, cap, paused, lifted };
}

/** A ticket is stuck when it is in fixing or verifying with no fix, verify or revise job queued or running (design addendum 43). */
export function stuckTickets(ctx: CoreContext): { id: string; state: string; title: string }[] {
  return ctx.db.all<{ id: string; state: string; title: string }>(`
    SELECT t.id, t.state, t.title FROM tickets t
    WHERE t.state IN ('fixing', 'verifying')
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.state IN ('queued', 'running') AND j.kind IN ('fix', 'verify', 'revise')
        AND (j.subject = t.id OR j.subject IN (SELECT p.id FROM prs p WHERE p.ticket_id = t.id)))
    ORDER BY t.updated_at`);
}

export const STUCK_ALERTED = (id: string) => `guard:stuck_alerted:${id}`;

export function runGuard(ctx: CoreContext, actor = 'scheduler'): {
  requeued: number; dead: number; paused: string[]; refresh: string[]; spend: SpendCheck; stuck: string[];
} {
  const touched = ctx.queue.requeueExpired({ onDead: deadJobHook(ctx) });
  const dead = touched.filter((j) => j.state === 'dead').length;
  if (touched.length) {
    ctx.db.repos.audit.insert({ actor: 'scheduler', action: 'guard.requeue_expired',
      detail: touched.map((j) => ({ id: j.id, state: j.state })) });
  }
  const paused = precisionPause(ctx.db, ctx.controls, ctx.config.limits.precision_pause_below, actor).map((p) => p.mode);
  const spend = checkSpend(ctx, actor);
  // Each stuck ticket is alerted once per state it gets stuck in.
  const stuck: string[] = [];
  for (const t of stuckTickets(ctx)) {
    const key = STUCK_ALERTED(t.id);
    if (ctx.db.repos.settings.get<string>(key) === t.state) continue;
    ctx.db.repos.settings.set(key, t.state);
    ctx.db.repos.audit.insert({ actor, action: 'guard.stuck_ticket', subject: t.id, detail: { state: t.state } });
    stuck.push(t.id);
  }
  const refresh = enqueueScoutRefresh(ctx, actor);
  return { requeued: touched.length - dead, dead, paused, refresh, spend, stuck };
}

export const guardHandler: JobHandler = {
  kind: 'guard',
  implemented: true,
  async handle(_job, ctx) {
    const r = runGuard(ctx, ctx.actor);
    if (r.spend.paused) {
      await notify(ctx, { level: 'alert', text: `Daily spend cap reached: $${r.spend.usd.toFixed(2)} of $${r.spend.cap.toFixed(2)}. All work is paused until tomorrow (or \`basset resume\`).` }, ctx.actor);
    }
    if (r.stuck.length) {
      await notify(ctx, { level: 'alert', text: `${r.stuck.length} ticket(s) are in fixing or verifying with no job working on them: ${r.stuck.join(', ')}. Check \`basset inspect ticket <id>\`.` }, ctx.actor);
    }
    for (const m of r.paused) await notify(ctx, { level: 'alert', text: `Crawler mode ${m} paused: precision fell below ${ctx.config.limits.precision_pause_below}.` }, ctx.actor);
    const busy = r.requeued + r.dead + r.paused.length + r.refresh.length + r.stuck.length + (r.spend.paused || r.spend.lifted ? 1 : 0);
    return { outcome: busy ? 'done' : 'nothing_found',
      summary: [`requeued ${r.requeued}, dead ${r.dead}`,
        r.paused.length ? `paused mode(s) ${r.paused.join(', ')} for low precision` : '',
        r.refresh.length ? `scout.refresh for ${r.refresh.join(', ')}` : '',
        `spend today $${r.spend.usd.toFixed(2)} of $${r.spend.cap.toFixed(2)}${r.spend.paused ? ' (paused all work)' : r.spend.lifted ? ' (lifted yesterday\'s spend pause)' : ''}`,
        r.stuck.length ? `stuck ticket(s) ${r.stuck.join(', ')}` : ''].filter(Boolean).join('; ') };
  },
};
