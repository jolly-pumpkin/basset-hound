// crawl.ui (technical design, "Job handlers"): pick a start route (stale first, weighted toward
// pinned, else random) and a random mode that is not paused; open a sandboxed browser; run the
// crawl_ui role with the MCP browser tools; collect hard signals throughout; store findings
// (label null). Findings that cite no evidence, or evidence this run did not produce, are dropped.
import type { CrawlUiResult } from '@basset/prompts';
import { runRole } from '../agent.ts';
import { iso } from '../clock.ts';
import { accountFor, openBrowserJob, storeRawFinding } from '../browser.ts';
import type { RouteRow } from '../db/rows.ts';
import { fingerprint } from '../fingerprint.ts';
import { routeMatches } from '@basset/browser';
import type { CoreContext, JobHandler } from './types.ts';
import { JobFailure } from './types.ts';
import { AccountCreationError, queueRetire, takeFreshAccount } from '../accounts/provision.ts';

export const STALE_AFTER_MS = 24 * 3600_000;
export const PINNED_WEIGHT = 3;

/** Deterministic PRNG (mulberry32) for --seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function weighted<T>(items: T[], weight: (t: T) => number, rand: () => number): T | undefined {
  const total = items.reduce((s, i) => s + weight(i), 0);
  if (!items.length || total <= 0) return items[Math.floor(rand() * items.length)];
  let x = rand() * total;
  for (const i of items) { x -= weight(i); if (x <= 0) return i; }
  return items.at(-1);
}

/** Routes a surface may crawl: matching its globs, not excluded or gone, not denylisted. */
export function candidateRoutes(ctx: CoreContext, surfaceId: string | null): RouteRow[] {
  const surface = ctx.config.crawl.surfaces.find((s) => s.id === surfaceId) ?? ctx.config.crawl.surfaces[0];
  const globs = surface?.routes ?? ['/**'];
  const denied = [...ctx.config.target.denylist.routes, ...ctx.db.repos.denylist.list({ status: 'active', kind: 'route' }).map((d) => d.pattern)];
  return ctx.db.repos.routes.list().filter((r) => ['pinned', 'active', 'discovered'].includes(r.status)
    && globs.some((g) => routeMatches(g, r.path_template))
    && !denied.some((d) => routeMatches(d, r.path_template))
    && !r.path_template.includes(':'));      // a templated path needs a concrete id; crawl reaches those by links
}

/** Stale first (never visited, or not in 24 h), weighted toward pinned; else weighted random. */
export function pickRoute(routes: RouteRow[], rand: () => number, now = Date.now()): RouteRow | undefined {
  const w = (r: RouteRow) => r.weight * (r.status === 'pinned' ? PINNED_WEIGHT : 1);
  const stale = routes.filter((r) => !r.last_visited_at || now - Date.parse(r.last_visited_at) > STALE_AFTER_MS);
  return weighted(stale.length ? stale : routes, w, rand);
}

export function pickMode(ctx: CoreContext, rand: () => number): string | undefined {
  const paused = new Set(ctx.controls.pauseState().modes);
  const modes = ctx.config.crawl.modes.filter((m) => !paused.has(m));
  return modes[Math.floor(rand() * modes.length)];
}

export const crawlUiHandler: JobHandler = {
  kind: 'crawl.ui',
  role: 'crawl_ui',
  implemented: true,
  async handle(job, ctx) {
    const p = ctx.params as { seed?: number | string; route?: string; mode?: string; account?: string; task?: string;
      fresh_account?: boolean | string; fresh_role?: string };
    const seed = p.seed !== undefined ? Number(p.seed) : Math.floor(Math.random() * 2 ** 31);
    const rand = rng(seed);
    const routes = candidateRoutes(ctx, job.subject);
    const route = p.route ? ctx.db.repos.routes.byTemplate(p.route) ?? ctx.db.repos.routes.upsert({ template: p.route, source: 'crawl' }).route
      : pickRoute(routes, rand, ctx.clock.now().getTime());
    if (!route) return { outcome: 'nothing_found', summary: 'no crawlable routes (run basset init or map.explore)' };
    const mode = p.mode ?? pickMode(ctx, rand);
    if (!mode) return { outcome: 'nothing_found', summary: 'every crawler mode is paused' };
    if (ctx.controls.pauseState().modes.includes(mode)) return { outcome: 'nothing_found', summary: `mode ${mode} is paused` };
    // fresh_account (param or surface): a newly created account for this run only, retired after
    // (design addendum 49). Fresh-state bugs (onboarding, empty states, first-run tours) need one.
    const surface = ctx.config.crawl.surfaces.find((x) => x.id === job.subject);
    const fresh = p.fresh_account === true || p.fresh_account === 'true' || Boolean(surface?.fresh_account);
    const freshRole = p.fresh_role ?? ctx.config.target.account_creation.roles[0];
    if (fresh && freshRole && ctx.controls.accountRolePaused(freshRole)) {
      return { outcome: 'nothing_found', summary: `crawlers for account role ${freshRole} are paused (login lost; see scout.refresh)` };
    }
    let freshId: string | null = null;
    if (fresh) {
      if (!freshRole) return { outcome: 'nothing_found', summary: 'fresh_account needs target.account_creation.roles' };
      try { freshId = (await takeFreshAccount(ctx, freshRole)).id; } catch (e) {
        if (e instanceof AccountCreationError) return { outcome: 'nothing_found', summary: `no fresh ${freshRole} account: ${e.message}` };
        throw e;
      }
    }
    const accountId = freshId ?? p.account ?? null;
    const role = accountFor(ctx, accountId).role;
    if (ctx.controls.accountRolePaused(role)) {
      if (freshId) queueRetire(ctx, freshId, ctx.actor);
      return { outcome: 'nothing_found', summary: `crawlers for account role ${role} are paused (login lost; see scout.refresh)` };
    }

    const tasks = JSON.parse(route.tasks) as string[];
    const pinned = ctx.config.discovery.pinned_flows.find((f) => f.start === route.path_template);
    const task = p.task ?? pinned?.task ?? tasks[Math.floor(rand() * tasks.length)] ?? `Use the ${route.title ?? route.path_template} page the way a customer would`;
    const discoveryRun = ctx.db.repos.runs.start({ jobId: job.id, role: 'crawl.ui.browser', mode });
    let bj: Awaited<ReturnType<typeof openBrowserJob>>;
    try {
      bj = await openBrowserJob(ctx, { runId: discoveryRun, actor: ctx.actor, accountId });
    } catch (e) {
      if (freshId) queueRetire(ctx, freshId, ctx.actor);
      throw e;
    }
    let stored = 0; let dropped = 0;
    try {
      await bj.session.navigate(route.path_template).catch((e) => { throw new JobFailure(`start route ${route.path_template}: ${(e as Error).message}`); });
      ctx.db.repos.routes.visited(route.id, iso(ctx.clock.now()));
      const signalsSoFar = bj.hub.all.map((s) => ({ kind: s.kind, title: s.title, observed: s.observed, evidence_ids: s.evidenceIds }));
      const res = await runRole(ctx, {
        role: 'crawl_ui', job, signal: ctx.signal, mode, handlers: bj.handlers(), accountRole: bj.account.role,
        slots: {
          job_json: JSON.stringify({ job_id: job.id, account_role: bj.account.role, start_route: route.path_template,
            step_budget: ctx.config.crawl.steps_per_run, allowed_hosts: ctx.config.target.allowed_hosts, seed }),
          customer_task: task,
          signals_so_far: JSON.stringify(signalsSoFar),
        },
      });
      ctx.db.run('UPDATE runs SET mode = :mode WHERE id = :id', { id: res.runId, mode });
      // Hard signals collected throughout: stored on the browser run.
      for (const s of bj.hub.all) { storeRawFinding(ctx, discoveryRun, s); stored++; }
      const result = res.envelope?.result as CrawlUiResult | null | undefined;
      const known = bj.session.evidenceIds;
      for (const f of result?.findings ?? []) {
        const cited = f.evidence_ids.filter((id) => known.has(id));
        if (!f.evidence_ids.length || cited.length !== f.evidence_ids.length) {
          dropped++;
          ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'finding.dropped', subject: res.runId,
            detail: { reason: f.evidence_ids.length ? 'cites evidence this run did not produce' : 'no evidence', title: f.title, kind: f.kind,
              evidence_ids: f.evidence_ids } });
          continue;
        }
        const step = bj.session.steps.filter((s) => s.n <= Math.max(f.step, 0));
        const path = new URL(step.at(-1)?.url ?? bj.job.page.url()).pathname;
        const templ = route.path_template === path ? route : (ctx.db.repos.routes.byTemplate(path) ?? route);
        const selector = await nearestSelector(bj, f);
        ctx.db.repos.findings.insert({
          runId: res.runId, routeId: templ.id, surface: 'ui', source: 'ai', kind: f.kind, title: f.title, expected: f.expected,
          observed: f.observed, reproSteps: step.length ? step : bj.session.steps, severity: f.severity, modelConfidence: f.confidence,
          fingerprint: fingerprint({ surface: 'ui', routeTemplate: templ.path_template, kind: f.kind, signatureType: 'selector', signature: selector }),
          evidenceIds: cited,
        });
        stored++;
      }
      for (const r of result?.new_routes_seen ?? []) {
        try { bj.guard.checkNavigate(r); ctx.db.repos.routes.upsert({ template: new URL(r, ctx.config.target.base_url).pathname, source: 'crawl' }); } catch { /* off-host or denylisted */ }
      }
      if (res.outcome === 'failed' || res.outcome === 'timeout') {
        throw new JobFailure(`crawl_ui run ${res.runId} ended ${res.outcome}`);
      }
      return { outcome: stored ? 'done' : 'nothing_found',
        summary: `route ${route.path_template}, mode ${mode}, seed ${seed}: ${stored} finding(s), ${dropped} dropped without evidence` };
    } finally {
      await bj.close();
      if (freshId) queueRetire(ctx, freshId, ctx.actor);
    }
  },
};

/** AI findings carry no selector; the nearest stable selector is the step's target, else the route. */
async function nearestSelector(bj: { session: { steps: { n: number; target?: string }[] } }, f: { step: number; title: string }): Promise<string> {
  const s = bj.session.steps.find((x) => x.n === f.step) ?? bj.session.steps.filter((x) => x.n <= f.step && x.target).at(-1);
  return s?.target ?? f.title;
}
