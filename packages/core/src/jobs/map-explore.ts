// map.explore (technical design, "Job handlers"): breadth-first crawl as each account role,
// template paths, call `explore` once per new page, upsert routes, add risky_controls to the
// denylist as `proposed`.
import { discover } from '../discovery.ts';
import type { JobHandler } from './types.ts';

export const mapExploreHandler: JobHandler = {
  kind: 'map.explore',
  role: 'explore',
  implemented: true,
  timeoutMs: (ctx) => Math.max(30 * 60_000, (ctx.config.harness.timeout_s.explore ?? 120) * 1000 * 20),
  async handle(job, ctx) {
    const r = await discover(ctx, { job, signal: ctx.signal });
    ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'map.explore', detail: r });
    return { outcome: r.added || r.updated ? 'done' : 'nothing_found',
      summary: `${r.added} route(s) added, ${r.updated} updated, ${r.explored} explored, ${r.proposedDenylist} denylist proposal(s)` };
  },
};
