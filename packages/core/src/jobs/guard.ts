// guard: requeue expired leases, auto-pause crawler modes under precision_pause_below (min 20
// verdicts; design addendum 18), and enqueue scout.refresh on its triggers. Daily spend caps and
// stuck-ticket alerts arrive in M7.
import type { CoreContext, JobHandler } from './types.ts';
import { deadJobHook } from './hooks.ts';
import { precisionPause } from '../metrics.ts';
import { enqueueScoutRefresh } from '../scout/triggers.ts';

export function runGuard(ctx: CoreContext, actor = 'scheduler'): { requeued: number; dead: number; paused: string[]; refresh: string[] } {
  const touched = ctx.queue.requeueExpired({ onDead: deadJobHook(ctx) });
  const dead = touched.filter((j) => j.state === 'dead').length;
  if (touched.length) {
    ctx.db.repos.audit.insert({ actor: 'scheduler', action: 'guard.requeue_expired',
      detail: touched.map((j) => ({ id: j.id, state: j.state })) });
  }
  const paused = precisionPause(ctx.db, ctx.controls, ctx.config.limits.precision_pause_below, actor).map((p) => p.mode);
  const refresh = enqueueScoutRefresh(ctx, actor);
  return { requeued: touched.length - dead, dead, paused, refresh };
}

export const guardHandler: JobHandler = {
  kind: 'guard',
  implemented: true,
  async handle(_job, ctx) {
    const r = runGuard(ctx, ctx.actor);
    return { outcome: r.requeued + r.dead + r.paused.length + r.refresh.length ? 'done' : 'nothing_found',
      summary: `requeued ${r.requeued}, dead ${r.dead}${r.paused.length ? `, paused mode(s) ${r.paused.join(', ')} for low precision` : ''}${
        r.refresh.length ? `, scout.refresh for ${r.refresh.join(', ')}` : ''}` };
  },
};
