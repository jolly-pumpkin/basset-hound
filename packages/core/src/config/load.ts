// Loads basset.yaml: parse YAML, refuse literal secrets, resolve ${ENV}, validate with Zod.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import { ConfigError } from '../errors.ts';
import { configSchema, configWarnings, type BassetConfig } from './schema.ts';

const ENV_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const SECRET_KEY = /token|password|key/i;

export interface LoadedConfig {
  config: BassetConfig;
  path: string;
  dir: string;
  /** Values of every resolved ${ENV} reference, for log and evidence redaction. */
  secrets: string[];
  /** Load-time warnings to print (configWarnings). */
  warnings: string[];
}

/** Paths of keys that look secret but hold a literal instead of a ${ENV} reference. */
export function findLiteralSecrets(value: unknown, path: string[] = []): string[] {
  const out: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((v, i) => out.push(...findLiteralSecrets(v, [...path, String(i)])));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const here = [...path, k];
      if (SECRET_KEY.test(k) && typeof v === 'string' && v !== '' && !ENV_REF.test(v)) {
        out.push(here.join('.'));
      }
      out.push(...findLiteralSecrets(v, here));
    }
  }
  return out;
}

/** Replaces every string of the form ${NAME} with process env NAME. */
export function resolveEnv(value: unknown, env: Record<string, string | undefined>,
  acc: { missing: Set<string>; secrets: Set<string> }): unknown {
  if (typeof value === 'string') {
    const m = ENV_REF.exec(value);
    if (!m) return value;
    const v = env[m[1]!];
    if (v === undefined) { acc.missing.add(m[1]!); return value; }
    if (v) acc.secrets.add(v);
    return v;
  }
  if (Array.isArray(value)) return value.map((v) => resolveEnv(v, env, acc));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveEnv(v, env, acc)]));
  }
  return value;
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => {
    const where = i.path.length ? i.path.join('.') : '(root)';
    if (i.code === 'unrecognized_keys') return `${where}: unknown key(s) ${i.keys.map((k) => `'${k}'`).join(', ')}`;
    return `${where}: ${i.message}`;
  });
}

export function parseConfig(raw: unknown, env: Record<string, string | undefined> = process.env):
  { config: BassetConfig; secrets: string[] } {
  const literals = findLiteralSecrets(raw);
  if (literals.length) {
    throw new ConfigError('Secrets must be ${ENV} references, never literals:', literals);
  }
  const acc = { missing: new Set<string>(), secrets: new Set<string>() };
  const resolved = resolveEnv(raw, env, acc);
  const parsed = configSchema.safeParse(resolved);
  if (!parsed.success) throw new ConfigError('basset.yaml is invalid:', formatIssues(parsed.error));
  if (acc.missing.size) {
    throw new ConfigError('basset.yaml references unset environment variables:', [...acc.missing].sort());
  }
  return { config: parsed.data, secrets: [...acc.secrets] };
}

export function loadConfig(path: string, env: Record<string, string | undefined> = process.env): LoadedConfig {
  const abs = resolve(path);
  if (!existsSync(abs)) throw new ConfigError(`Config file not found: ${abs}`);
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(abs, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Could not parse ${abs}: ${(err as Error).message}`);
  }
  const { config, secrets } = parseConfig(raw, env);
  const dir = dirname(abs);
  const rel = (p: string) => (isAbsolute(p) ? p : resolve(dir, p));
  config.db = rel(config.db);
  const pc = config.product_context;
  for (const k of ['what_good_looks_like', 'known_quirks', 'needs_design_call'] as const) {
    if (pc[k]) pc[k] = rel(pc[k]!);
  }
  return { config, path: abs, dir, secrets, warnings: configWarnings(config) };
}

/** Refuses to run against a production host unless allow_production is set. */
export function assertSafeTarget(config: BassetConfig): void {
  const host = new URL(config.target.base_url).host;
  const hostname = new URL(config.target.base_url).hostname;
  const isProd = config.production_hosts.some((h) => h === host || h === hostname);
  if (isProd && !config.allow_production) {
    throw new ConfigError(`target.base_url ${config.target.base_url} is listed in production_hosts; ` +
      'refusing to start (set allow_production: true to override; only read-only flows will run)');
  }
}
