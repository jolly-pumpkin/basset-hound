// Plugin loading (technical design, "Plugin API": loading and isolation, versioning, ctx).
// Plugins load at startup in the daemon process. The loader refuses a plugin built for another
// plugin-api major, validates each implementation's options with its Zod schema, hands `create`
// a scoped ctx (logger, host-restricted fetch, namespaced kv, deployment name), and wraps every
// method call in a timeout (default 30 s).
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  API_VERSION, PLUGIN_KINDS, type KindMap, type PluginContext, type PluginDefinition, type PluginKind,
} from '@basset/plugin-api';
import type { BassetConfig } from './config/schema.ts';
import type { Db } from './db/index.ts';
import { ConfigError } from './errors.ts';
import type { Logger } from './log.ts';

export const PLUGIN_CALL_TIMEOUT_MS = 30_000;

interface Registered { plugin: string; impl: { options: { safeParse(v: unknown): { success: boolean; data?: unknown; error?: { issues: { path: PropertyKey[]; message: string }[] } } }; create: (o: unknown, ctx: PluginContext) => unknown } }

export class PluginRegistry {
  readonly #impls = new Map<string, Registered>();
  readonly loaded: { name: string; apiVersion: number }[] = [];
  readonly #config: BassetConfig;
  readonly #db: Db | null;
  readonly #log: Logger | null;
  readonly #baseDir: string;

  constructor(config: BassetConfig, opts: { db?: Db; log?: Logger; baseDir?: string } = {}) {
    this.#config = config;
    this.#db = opts.db ?? null;
    this.#log = opts.log ?? null;
    this.#baseDir = opts.baseDir ?? process.cwd();
  }

  /** Registers a plugin definition (already imported). */
  add(def: PluginDefinition): this {
    if (def.apiVersion !== API_VERSION) {
      throw new ConfigError(`Plugin ${def.name} targets plugin-api v${def.apiVersion}; this Basset needs v${API_VERSION}`);
    }
    for (const kind of PLUGIN_KINDS) {
      for (const [id, impl] of Object.entries(def.provides[kind] ?? {})) {
        const key = `${kind}:${id}`;
        const prev = this.#impls.get(key);
        if (prev) throw new ConfigError(`Plugin implementation ${kind} '${id}' is provided by both ${prev.plugin} and ${def.name}`);
        this.#impls.set(key, { plugin: def.name, impl: impl as unknown as Registered['impl'] });
      }
    }
    this.loaded.push({ name: def.name, apiVersion: def.apiVersion });
    return this;
  }

  /** Imports every package or local path named in `plugins:`. */
  async loadAll(): Promise<this> {
    for (const spec of this.#config.plugins) {
      const target = spec.startsWith('.') || isAbsolute(spec) ? pathToFileURL(resolve(this.#baseDir, spec)).href : spec;
      let mod: { default?: PluginDefinition };
      try { mod = await import(target) as { default?: PluginDefinition }; } catch (e) {
        throw new ConfigError(`Could not load plugin ${spec}: ${(e as Error).message}`);
      }
      if (!mod.default?.provides) throw new ConfigError(`Plugin ${spec} has no default export from definePlugin`);
      this.add(mod.default);
    }
    return this;
  }

  has(kind: PluginKind, id: string): boolean { return this.#impls.has(`${kind}:${id}`); }

  ids(kind: PluginKind): string[] {
    return [...this.#impls.keys()].filter((k) => k.startsWith(`${kind}:`)).map((k) => k.slice(kind.length + 1));
  }

  /** Validates options and creates an implementation, with every method call time-limited. */
  async create<K extends PluginKind>(kind: K, id: string, options: Record<string, unknown> = {},
    timeoutMs = PLUGIN_CALL_TIMEOUT_MS): Promise<KindMap[K]> {
    const reg = this.#impls.get(`${kind}:${id}`);
    if (!reg) {
      throw new ConfigError(`No ${kind} plugin '${id}' (available: ${this.ids(kind).join(', ') || 'none'})`);
    }
    const parsed = reg.impl.options.safeParse(options);
    if (!parsed.success) {
      throw new ConfigError(`Options for ${kind} '${id}' are invalid:`,
        (parsed.error?.issues ?? []).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
    }
    // The plugin's fetch may reach hosts named in its options, defaults included (e.g. api_url).
    const instance = await reg.impl.create(parsed.data, this.context(id, { ...options, ...(parsed.data as Record<string, unknown>) }));
    return withTimeouts(instance as object, `${kind} '${id}'`, timeoutMs) as KindMap[K];
  }

  context(id: string, options: Record<string, unknown>): PluginContext {
    const log = this.#log?.child({ plugin: id });
    const allowed = new Set([...(this.#config.plugins_network[id] ?? []), ...hostsIn(options)]);
    const db = this.#db;
    const ns = `plugin:${id}:`;
    return {
      deployment: this.#config.name,
      baseDir: this.#baseDir,
      logger: {
        debug: (m, d) => log?.debug(d ?? {}, m), info: (m, d) => log?.info(d ?? {}, m),
        warn: (m, d) => log?.warn(d ?? {}, m), error: (m, d) => log?.error(d ?? {}, m),
      },
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        if (!allowed.has(url.host) && !allowed.has(url.hostname)) {
          throw new Error(`plugin ${id} may not fetch ${url.host} (allow it in plugins_network)`);
        }
        return fetch(input, init);
      }) as typeof fetch,
      kv: {
        async get(k) { return db?.repos.settings.get<string>(ns + k) ?? null; },
        async set(k, v) { db?.repos.settings.set(ns + k, v); },
        async delete(k) { db?.repos.settings.delete(ns + k); },
      },
    };
  }
}

/** Hosts named in a plugin's options (any string value that parses as an http(s) URL). */
export function hostsIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string' && /^https?:\/\//.test(v)) {
    try { const u = new URL(v); out.push(u.host, u.hostname); } catch { /* not a URL */ }
  } else if (Array.isArray(v)) v.forEach((x) => hostsIn(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => hostsIn(x, out));
  return out;
}

export class PluginTimeoutError extends Error {}

/** Proxies an implementation so every async method rejects after `ms`. */
export function withTimeouts<T extends object>(target: T, label: string, ms: number): T {
  return new Proxy(target, {
    get(t, prop, recv) {
      const v = Reflect.get(t, prop, recv) as unknown;
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        const out = (v as (...a: unknown[]) => unknown).apply(t, args);
        if (!(out instanceof Promise)) return out;
        let timer: ReturnType<typeof setTimeout>;
        return Promise.race([
          out.finally(() => clearTimeout(timer)),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new PluginTimeoutError(`${label}.${String(prop)} timed out after ${ms} ms`)), ms);
          }),
        ]);
      };
    },
  });
}
