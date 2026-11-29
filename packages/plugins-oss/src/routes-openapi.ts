// routes-openapi (technical design, "OSS plugins"): paths from an OpenAPI file (3.x, JSON or YAML)
// as a RouteSource. `{id}` parameters become `:id`; only paths with one of `methods` are listed.
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { parse } from 'yaml';
import { z, type PluginContext, type RouteSource } from '@basset/plugin-api';

export const routesOpenapiOptions = z.strictObject({
  /** Path to the OpenAPI file, relative to basset.yaml. */
  file: z.string().nullable().default(null),
  /** Or a URL to fetch it from (its host is the only one the plugin may reach). */
  url: z.url().nullable().default(null),
  methods: z.array(z.enum(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'])).default(['get']),
  /** Prefixed to every path (when the API is served under one), e.g. '/api'. */
  base_path: z.string().default(''),
}).refine((o) => Boolean(o.file) !== Boolean(o.url), { message: 'set exactly one of file or url' });

export function openapiRoutes(doc: unknown, o: { methods: readonly string[]; base_path: string }): { path: string }[] {
  const paths = (doc as { paths?: Record<string, Record<string, unknown>> } | null)?.paths;
  if (!paths || typeof paths !== 'object') throw new Error('routes-openapi: the document has no paths object');
  const out = new Set<string>();
  for (const [p, item] of Object.entries(paths)) {
    if (!item || typeof item !== 'object' || !o.methods.some((m) => m in item)) continue;
    const templ = `${o.base_path.replace(/\/$/, '')}${p}`.replace(/\{([^}]+)\}/g, ':$1');
    out.add(templ.startsWith('/') ? templ : `/${templ}`);
  }
  return [...out].sort().map((path) => ({ path }));
}

export class OpenapiRoutes implements RouteSource {
  readonly #o: z.output<typeof routesOpenapiOptions>;
  readonly #ctx: Pick<PluginContext, 'fetch' | 'baseDir'>;
  constructor(o: z.output<typeof routesOpenapiOptions>, ctx: Pick<PluginContext, 'fetch' | 'baseDir'>) { this.#o = o; this.#ctx = ctx; }

  async listRoutes(): Promise<{ path: string }[]> {
    let text: string;
    if (this.#o.file) {
      text = await readFile(isAbsolute(this.#o.file) ? this.#o.file : resolve(this.#ctx.baseDir, this.#o.file), 'utf8');
    } else {
      const res = await this.#ctx.fetch(this.#o.url!);
      if (!res.ok) throw new Error(`routes-openapi: ${this.#o.url} answered ${res.status}`);
      text = await res.text();
    }
    return openapiRoutes(parse(text) as unknown, this.#o);
  }
}

export const createOpenapiRoutes = (o: z.output<typeof routesOpenapiOptions>, ctx: PluginContext) => new OpenapiRoutes(o, ctx);
