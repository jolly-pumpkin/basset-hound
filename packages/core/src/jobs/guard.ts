// guard: requeue expired leases. (Auto-pause under precision_pause_below, daily spend caps and
// stuck-ticket alerts arrive with the milestones that produce those numbers: M4 and M7.)
import type { CoreContext, JobHandler } from './types.ts';
import { deadJobHook } from './hooks.ts';

export function runGuard(ctx: CoreContext): { requeued: number; dead: number } {
  const touched = ctx.queue.requeueExpired({ onDead: deadJobHook(ctx) });
  const dead = touched.filter((j) => j.state === 'dead').length;
  if (touched.length) {
    ctx.db.repos.audit.insert({ actor: 'scheduler', action: 'guard.requeue_expired',
      detail: touched.map((j) => ({ id: j.id, state: j.state })) });
  }
  return { requeued: touched.length - dead, dead };
}

export const guardHandler: JobHandler = {
  kind: 'guard',
  implemented: true,
  async handle(_job, ctx) {
    const r = runGuard(ctx);
    return { outcome: r.requeued + r.dead ? 'done' : 'nothing_found', summary: `requeued ${r.requeued}, dead ${r.dead}` };
  },
};
