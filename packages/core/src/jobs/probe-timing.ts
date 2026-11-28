// probe.timing (technical design, "Job handlers"): double-submit, throttled-network and
// back/refresh/two-tab probes on pinned flows, no model. Findings have source `probe`.
import { PROBE_KINDS, runProbe } from '@basset/browser';
import { openBrowserJob, storeRawFinding } from '../browser.ts';
import type { JobHandler } from './types.ts';

export const probeTimingHandler: JobHandler = {
  kind: 'probe.timing',
  implemented: true,
  timeoutMs: (ctx) => Math.max(10 * 60_000, ctx.config.discovery.pinned_flows.length * 4 * 90_000),
  async handle(job, ctx) {
    const p = ctx.params as { flow?: string; probe?: string };
    const flows = ctx.config.discovery.pinned_flows.filter((f) => !p.flow || f.id === p.flow);
    const kinds = PROBE_KINDS.filter((k) => !p.probe || k === p.probe);
    if (!flows.length) return { outcome: 'nothing_found', summary: 'no pinned flows' };
    let found = 0;
    for (const flow of flows) {
      const runId = ctx.db.repos.runs.start({ jobId: job.id, role: 'probe.timing', mode: flow.id });
      let n = 0;
      try {
        for (const kind of kinds) {
          if (ctx.signal.aborted) break;
          const bj = await openBrowserJob(ctx, { runId, actor: ctx.actor, record: false });
          try {
            const raw = await runProbe(kind, { context: bj.job.context, page: bj.job.page, guard: bj.guard, evidence: bj.evidence, account: bj.account }, flow);
            for (const f of raw) { storeRawFinding(ctx, runId, f); n++; }
          } finally { await bj.close(); }
        }
        ctx.db.repos.runs.finish(runId, { outcome: n ? 'done' : 'nothing_found' });
      } catch (e) {
        ctx.db.repos.runs.finish(runId, { outcome: 'failed' });
        throw e;
      }
      found += n;
    }
    return { outcome: found ? 'done' : 'nothing_found', summary: `${found} finding(s) on ${flows.length} pinned flow(s)` };
  },
};
