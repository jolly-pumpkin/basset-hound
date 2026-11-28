// definePlugin and the context every plugin `create` receives (technical design, "Plugin API").
import type { z } from 'zod';
import type { HarnessAdapter } from './harness.ts';
import type {
  CodeHost, EvidenceStore, EventTrigger, MessageSink, Notifier, ReleaseHook, RouteSource,
  TargetAuth, Tracker,
} from './interfaces.ts';

/** Major version of @basset/plugin-api. The loader refuses plugins built for another major. */
export const API_VERSION = 1;

export interface PluginLogger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface PluginKv {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface PluginContext {
  logger: PluginLogger;
  /** fetch that refuses hosts the deployment has not allowlisted for this plugin. */
  fetch: typeof fetch;
  /** key-value store namespaced to the plugin (backed by settings). */
  kv: PluginKv;
  deployment: string;
  /** Directory of basset.yaml; relative paths in plugin options resolve against it. */
  baseDir: string;
}

export interface KindMap {
  tracker: Tracker;
  codeHost: CodeHost;
  notifier: Notifier;
  evidence: EvidenceStore;
  auth: TargetAuth;
  messageSink: MessageSink;
  eventTrigger: EventTrigger;
  routeSource: RouteSource;
  releaseHook: ReleaseHook;
  harness: HarnessAdapter;
}

export type PluginKind = keyof KindMap;
export const PLUGIN_KINDS: readonly PluginKind[] = ['tracker', 'codeHost', 'notifier', 'evidence',
  'auth', 'messageSink', 'eventTrigger', 'routeSource', 'releaseHook', 'harness'];

export interface Implementation<K extends PluginKind, S extends z.ZodType = z.ZodType> {
  options: S;
  create: (options: z.output<S>, ctx: PluginContext) => KindMap[K] | Promise<KindMap[K]>;
}

export type Provides = {
  [K in PluginKind]?: Record<string, Implementation<K, any>>;
};

export interface PluginDefinition {
  name: string;          // package name
  apiVersion: number;    // major version of plugin-api it targets
  provides: Provides;
}

export function definePlugin<const P extends PluginDefinition>(p: P): P {
  return p;
}
