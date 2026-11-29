// routes-nextjs (technical design, "OSS plugins"): reads a Next.js build's route manifests as a
// RouteSource. App Router pages come from the app paths manifest (keys like /settings/[id]/page;
// .next/server/app-paths-manifest.json, or .next/app-path-routes-manifest.json, or the older
// .next/app-paths-manifest.json), Pages Router pages from .next/routes-manifest.json (static and
// dynamic routes, minus the App Router's route handlers). Checked against Next.js 16.4. Route groups `(name)` and parallel slots `@name` are dropped, `[x]` / `[...x]` / `[[...x]]`
// become `:x`, and API routes, route handlers and Next's internal pages are left out.
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z, type PluginContext, type RouteSource } from '@basset/plugin-api';

export const routesNextjsOptions = z.strictObject({
  /** The Next.js project directory (holding .next/), relative to basset.yaml. */
  dir: z.string(),
  /** The build directory inside it (next.config distDir). */
  dist_dir: z.string().default('.next'),
});

const INTERNAL = /^\/(_next|_app|_document|_error|_global-error|404|500|_not-found)(\/|$)/;

/** One App Router manifest key (or Pages Router page) as a Basset template, or null to skip it. */
export function nextTemplate(key: string): string | null {
  let p = key;
  if (p.endsWith('/route')) return null;                         // route handlers are not pages
  p = p.replace(/\/page$/, '') || '/';
  const segs = p.split('/').filter(Boolean)
    .filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith('@'))     // route groups, parallel slots
    .map((s) => s.replace(/^\[\[?(?:\.\.\.)?([^\]]+)\]?\]$/, ':$1'));
  const t = `/${segs.join('/')}`;
  if (t === '/api' || t.startsWith('/api/') || INTERNAL.test(t)) return null;
  return t;
}

export class NextjsRoutes implements RouteSource {
  readonly #root: string;
  readonly #dist: string;
  constructor(o: z.output<typeof routesNextjsOptions>, ctx: Pick<PluginContext, 'baseDir'>) {
    this.#root = isAbsolute(o.dir) ? o.dir : resolve(ctx.baseDir, o.dir);
    this.#dist = o.dist_dir;
  }

  async listRoutes(): Promise<{ path: string }[]> {
    const dir = join(this.#root, this.#dist);
    const apps = [join(dir, 'server', 'app-paths-manifest.json'), join(dir, 'app-path-routes-manifest.json'), join(dir, 'app-paths-manifest.json')]
      .filter((p) => existsSync(p));
    const pages = join(dir, 'routes-manifest.json');
    if (!apps.length && !existsSync(pages)) throw new Error(`routes-nextjs: no route manifest in ${dir} (run next build first)`);
    const out = new Set<string>();
    const handlers = new Set<string>();
    for (const app of apps) {
      for (const key of Object.keys(JSON.parse(await readFile(app, 'utf8')) as Record<string, string>)) {
        if (key.endsWith('/route')) { const h = nextTemplate(key.replace(/\/route$/, '/page')); if (h) handlers.add(h); continue; }
        const t = nextTemplate(key);
        if (t) out.add(t);
      }
    }
    if (existsSync(pages)) {
      const m = JSON.parse(await readFile(pages, 'utf8')) as { staticRoutes?: { page: string }[]; dynamicRoutes?: { page: string }[] };
      for (const r of [...(m.staticRoutes ?? []), ...(m.dynamicRoutes ?? [])]) {
        const t = nextTemplate(r.page.endsWith('/page') ? r.page : `${r.page}/page`);
        if (t && !handlers.has(t)) out.add(t);
      }
    }
    return [...out].sort().map((path) => ({ path }));
  }
}

export const createNextjsRoutes = (o: z.output<typeof routesNextjsOptions>, ctx: PluginContext) => new NextjsRoutes(o, ctx);
