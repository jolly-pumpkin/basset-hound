// Discovery (technical design: `basset init` and `map.explore`). Mostly deterministic code:
// seeds, pinned flows, the sitemap (when present), RouteSource plugins, then a breadth-first crawl
// as each account role, with paths templated. The `explore` role is called once per new page
// (a template not already in `routes`) to name it, list customer tasks and flag risky controls;
// risky controls go to the denylist as `proposed`, for a human to confirm in `basset map review`.
import { trimmedDom } from '@basset/browser';
import type { ExploreResult } from '@basset/prompts';
import { announceLogin, type BrowserJob, openBrowserJob, pluginsFor } from './browser.ts';
import { clearSessions, saveSession, sessionReuse } from './auth/sessions.ts';
import type { JobRow } from './db/index.ts';
import type { RouteSource } from './db/rows.ts';
import type { CoreContext } from './jobs/types.ts';
import { runRole } from './agent.ts';
import { templatePath } from './routes.ts';

export interface DiscoveryResult {
  added: number;
  updated: number;
  explored: number;
  proposedDenylist: number;
  pages: number;
  notes: string[];
}

export interface DiscoveryOptions {
  job: JobRow;
  signal: AbortSignal;
  /** Skip the breadth-first crawl and explore calls (seeds, sitemap and route sources only). */
  noExplore?: boolean;
}

/** <loc> entries of a sitemap, as same-origin paths. */
export function parseSitemap(xml: string, baseUrl: string): string[] {
  const origin = new URL(baseUrl).origin;
  const out: string[] = [];
  for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    try {
      const u = new URL(m[1]!.replace(/&amp;/g, '&'), baseUrl);
      if (u.origin === origin) out.push(u.pathname);
    } catch { /* not a URL */ }
  }
  return out;
}

export async function fetchSitemap(ctx: CoreContext): Promise<{ paths: string[]; note: string }> {
  const setting = ctx.config.discovery.sitemap;
  if (setting === 'off') return { paths: [], note: 'sitemap: off' };
  const url = setting === 'auto' ? new URL('/sitemap.xml', ctx.config.target.base_url).href : new URL(setting, ctx.config.target.base_url).href;
  const host = new URL(url).host;
  if (!ctx.config.target.allowed_hosts.includes(host)) return { paths: [], note: `sitemap: ${host} is not in allowed_hosts; skipped` };
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { paths: [], note: `sitemap: ${url} returned ${res.status}${setting === 'auto' ? ' (none present)' : ''}` };
    const paths = parseSitemap(await res.text(), ctx.config.target.base_url);
    return { paths, note: `sitemap: ${paths.length} path(s) from ${url}` };
  } catch (e) {
    return { paths: [], note: `sitemap: ${url} unreachable (${(e as Error).message})` };
  }
}

export async function discover(ctx: CoreContext, o: DiscoveryOptions): Promise<DiscoveryResult> {
  const r: DiscoveryResult = { added: 0, updated: 0, explored: 0, proposedDenylist: 0, pages: 0, notes: [] };
  const known = new Set(ctx.db.repos.routes.list().map((x) => x.path_template));
  const upsert = (path: string, source: RouteSource, extra: { roles?: string[]; title?: string | null; tasks?: string[] } = {}) => {
    const { created } = ctx.db.repos.routes.upsert({ template: templatePath(path), source, ...extra });
    if (created) r.added++; else r.updated++;
  };
  const d = ctx.config.discovery;
  for (const s of d.seeds) upsert(s, 'seed');
  for (const f of d.pinned_flows) upsert(f.start, 'pinned', { tasks: [f.task] });
  const sm = await fetchSitemap(ctx);
  r.notes.push(sm.note);
  for (const p of sm.paths) upsert(p, 'sitemap');
  if (d.route_sources.length) {
    const plugins = await pluginsFor(ctx);
    for (const ref of d.route_sources) {
      const src = await plugins.create('routeSource', typeof ref === 'string' ? ref : ref.plugin, typeof ref === 'string' ? {} : ref.options);
      for (const x of await src.listRoutes()) upsert(x.path, 'manifest', { roles: x.roles });
    }
  }
  if (o.noExplore) return r;

  const starts = [...new Set([...d.seeds, ...d.pinned_flows.map((f) => f.start), ...sm.paths])];
  const roles = new Map<string, string>();     // account role -> account id (one account per role)
  for (const a of ctx.config.target.accounts) if (!roles.has(a.role)) roles.set(a.role, a.id);
  const exploredTemplates = new Set<string>();
  for (const [role, accountId] of roles) {
    if (o.signal.aborted) break;
    await crawlAs(ctx, o, r, { role, accountId, starts, known, exploredTemplates, upsert });
  }
  return r;
}

async function crawlAs(ctx: CoreContext, o: DiscoveryOptions, r: DiscoveryResult, s: {
  role: string; accountId: string; starts: string[]; known: Set<string>; exploredTemplates: Set<string>;
  upsert: (path: string, source: RouteSource, extra?: { roles?: string[]; title?: string | null; tasks?: string[] }) => void;
}) {
  const { max_depth: maxDepth, max_pages: maxPages } = ctx.config.discovery.explore;
  const runId = ctx.db.repos.runs.start({ jobId: o.job.id, role: 'map.explore', mode: `as:${s.role}` });
  let bj: BrowserJob | null = null;
  const origin = new URL(ctx.config.target.base_url).origin;
  try {
    bj = await openBrowserJob(ctx, { runId, actor: `job:${o.job.id}`, accountId: s.accountId, record: false });
    const queue: { path: string; depth: number }[] = s.starts.map((p) => ({ path: p, depth: 0 }));
    const visited = new Set<string>();
    let pages = 0;
    while (queue.length && pages < maxPages && !o.signal.aborted) {
      const { path, depth } = queue.shift()!;
      const template = templatePath(path);
      if (visited.has(template)) continue;
      visited.add(template);
      try { bj.guard.checkNavigate(path); } catch { continue; }     // refused and audited
      const page = bj.job.page;
      const res = await page.goto(new URL(path, origin).href, { waitUntil: 'domcontentloaded' }).catch(() => null);
      await page.waitForLoadState('load', { timeout: 5000 }).catch(() => {});
      pages++;
      const landed = new URL(page.url());
      if (landed.origin !== origin) continue;
      if (!res || res.status() >= 400) continue;
      const landedTemplate = templatePath(landed.pathname);
      // A link that ends the session (sign out) would leave every later page on the login screen:
      // sign back in at once, and propose the link for the denylist (basset map review decides).
      if (!(await bj.auth.isLoggedIn(page).catch(() => true))) {
        // With saved sessions on, the saved one just ended too: drop it and save the new login.
        const reuse = sessionReuse(ctx.config);
        if (reuse) { clearSessions(ctx, { accountId: bj.account.id }, `job:${o.job.id}`); announceLogin(ctx, bj.account, `job:${o.job.id}`); }
        await bj.auth.login(bj.job.context as never, bj.account);
        if (reuse) await saveSession(ctx, bj.account.id, bj.job.context, `job:${o.job.id}`);
        if (landedTemplate !== template) {
          const { created } = ctx.db.repos.denylist.propose({ kind: 'route', pattern: template, source: `explore:${template}:ends_session` });
          if (created) r.proposedDenylist++;
          ctx.db.repos.audit.insert({ actor: `job:${o.job.id}`, action: 'discovery.session_ended', subject: template, detail: { role: s.role } });
          continue;
        }
      }
      if (landedTemplate !== template && visited.has(landedTemplate)) continue;   // redirected somewhere known
      visited.add(landedTemplate);
      let title: string | null = null; let tasks: string[] = [];
      if (!s.known.has(landedTemplate) && !s.exploredTemplates.has(landedTemplate)) {
        s.exploredTemplates.add(landedTemplate);
        const ex = await explorePage(ctx, o, bj, { role: s.role, depth, template: landedTemplate, known: [...s.known] });
        if (ex) {
          r.explored++;
          title = ex.page_name; tasks = ex.tasks;
          for (const c of ex.risky_controls) {
            const { created } = ctx.db.repos.denylist.propose({ kind: 'selector', pattern: c.selector, source: `explore:${landedTemplate}:${c.why}` });
            if (created) r.proposedDenylist++;
          }
        }
      }
      s.upsert(landed.pathname, 'explore', { roles: [s.role], title, tasks });
      if (depth >= maxDepth) continue;
      const links = await page.$$eval('a[href]', (as) => as.map((a) => (a as unknown as { href: string }).href)).catch(() => [] as string[]);
      for (const href of links) {
        let u: URL;
        try { u = new URL(href); } catch { continue; }
        if (u.origin !== origin) continue;
        if (!visited.has(templatePath(u.pathname))) queue.push({ path: u.pathname, depth: depth + 1 });
      }
    }
    r.pages += pages;
    ctx.db.repos.runs.finish(runId, { outcome: 'done' });
  } catch (e) {
    ctx.db.repos.runs.finish(runId, { outcome: 'failed' });
    throw e;
  } finally {
    await bj?.close();
  }
}

/** One explore-role call for a new page: screenshot + trimmed DOM + URL in, labels out. */
async function explorePage(ctx: CoreContext, o: DiscoveryOptions, bj: BrowserJob, p: { role: string; depth: number; template: string; known: string[] }): Promise<ExploreResult | null> {
  const page = bj.job.page;
  const shot = await bj.evidence.save({ kind: 'screenshot', name: 'explore.png', mime: 'image/png', data: await page.screenshot(), caption: p.template });
  const dom = await trimmedDom(page);
  const res = await runRole(ctx, {
    role: 'explore', job: o.job, signal: o.signal, allowedTools: [],
    slots: {
      job_json: JSON.stringify({ job_id: o.job.id, account_role: p.role, depth: p.depth, known_routes: p.known.slice(0, 200),
        allowed_hosts: ctx.config.target.allowed_hosts }),
      url: page.url(), templated_path: p.template, shot_id: shot, trimmed_dom: dom,
    },
  });
  if (res.outcome !== 'done' || !res.envelope?.result) return null;
  return res.envelope.result as ExploreResult;
}
