// guard: requeue expired leases, and auto-pause crawler modes under precision_pause_below (min 20
// verdicts; design addendum 18). Daily spend caps and stuck-ticket alerts arrive in M7.
import type { CoreContext, JobHandler } from './types.ts';
import { deadJobHook } from './hooks.ts';
import { precisionPause } from '../metrics.ts';

export function runGuard(ctx: CoreContext, actor = 'scheduler'): { requeued: number; dead: number; paused: string[] } {
  const touched = ctx.queue.requeueExpired({ onDead: deadJobHook(ctx) });
  const dead = touched.filter((j) => j.state === 'dead').length;
  if (touched.length) {
    ctx.db.repos.audit.insert({ actor: 'scheduler', action: 'guard.requeue_expired',
      detail: touched.map((j) => ({ id: j.id, state: j.state })) });
  }
  const paused = precisionPause(ctx.db, ctx.controls, ctx.config.limits.precision_pause_below, actor).map((p) => p.mode);
  return { requeued: touched.length - dead, dead, paused };
}

export const guardHandler: JobHandler = {
  kind: 'guard',
  implemented: true,
  async handle(_job, ctx) {
    const r = runGuard(ctx, ctx.actor);
    return { outcome: r.requeued + r.dead + r.paused.length ? 'done' : 'nothing_found',
      summary: `requeued ${r.requeued}, dead ${r.dead}${r.paused.length ? `, paused mode(s) ${r.paused.join(', ')} for low precision` : ''}` };
  },
};
