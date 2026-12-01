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

/** Replaces every string of the form ${NAME} with process env NAME; unset ones are recorded with their key paths. */
export function resolveEnv(value: unknown, env: Record<string, string | undefined>,
  acc: { missing: Set<string>; secrets: Set<string>; missingAt?: Map<string, string[][]> }, path: string[] = []): unknown {
  if (typeof value === 'string') {
    const m = ENV_REF.exec(value);
    if (!m) return value;
    const v = env[m[1]!];
    if (v === undefined) {
      acc.missing.add(m[1]!);
      if (acc.missingAt) acc.missingAt.set(m[1]!, [...(acc.missingAt.get(m[1]!) ?? []), path]);
      return value;
    }
    if (v) acc.secrets.add(v);
    return v;
  }
  if (Array.isArray(value)) return value.map((v, i) => resolveEnv(v, env, acc, [...path, String(i)]));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveEnv(v, env, acc, [...path, k])]));
  }
  return value;
}

/**
 * The section a key path belongs to when that section is switched off in this config, else null
 * (the key is in use). An unset ${VAR} is an error only where it is in use; elsewhere a warning.
 */
export function unusedSection(path: string[], config: BassetConfig): string | null {
  const [top, second, third] = path;
  if ((top === 'fix' || top === 'code_host') && !config.fix) return `${top} (fix is not configured)`;
  if (top === 'notifications') {
    if (!config.notifications.enabled) return 'notifications (notifications.enabled is false)';
    if (second === 'sink_options' && third && third !== config.notifications.sink.email && third !== config.notifications.sink.sms) {
      return `notifications.sink_options.${third} (not the selected email or SMS sink)`;
    }
  }
  if (top === 'target' && second === 'account_creation' && !config.target.account_creation.enabled) {
    return 'target.account_creation (enabled is false)';
  }
  if (top === 'review_pr' && !config.review_pr.enabled) return 'review_pr (enabled is false)';
  return null;
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => {
    const where = i.path.length ? i.path.join('.') : '(root)';
    if (i.code === 'unrecognized_keys') return `${where}: unknown key(s) ${i.keys.map((k) => `'${k}'`).join(', ')}`;
    return `${where}: ${i.message}`;
  });
}

export function parseConfig(raw: unknown, env: Record<string, string | undefined> = process.env):
  { config: BassetConfig; secrets: string[]; warnings: string[] } {
  const literals = findLiteralSecrets(raw);
  if (literals.length) {
    throw new ConfigError('Secrets must be ${ENV} references, never literals:', literals);
  }
  const acc = { missing: new Set<string>(), secrets: new Set<string>(), missingAt: new Map<string, string[][]>() };
  const resolved = resolveEnv(raw, env, acc);
  const parsed = configSchema.safeParse(resolved);
  if (!parsed.success) throw new ConfigError('basset.yaml is invalid:', formatIssues(parsed.error));
  const missing: string[] = [];
  const warnings: string[] = [];
  for (const name of [...acc.missing].sort()) {
    const paths = acc.missingAt.get(name) ?? [];
    const off = paths.map((p) => unusedSection(p, parsed.data));
    if (off.length && off.every((o) => o !== null)) {
      warnings.push(`\${${name}} is unset; it is used only by ${[...new Set(off)].join(', ')}, which is off. Set it before turning that on.`);
    } else missing.push(`${name} (${paths.map((p) => p.join('.')).join(', ')})`);
  }
  if (missing.length) {
    throw new ConfigError('basset.yaml references unset environment variables (set them in your shell or .env):', missing);
  }
  return { config: parsed.data, secrets: [...acc.secrets], warnings };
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
  const { config, secrets, warnings } = parseConfig(raw, env);
  const dir = dirname(abs);
  const rel = (p: string) => (isAbsolute(p) ? p : resolve(dir, p));
  config.db = rel(config.db);
  const pc = config.product_context;
  for (const k of ['what_good_looks_like', 'known_quirks', 'needs_design_call'] as const) {
    if (pc[k]) pc[k] = rel(pc[k]!);
  }
  return { config, path: abs, dir, secrets, warnings: [...warnings, ...configWarnings(config)] };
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
