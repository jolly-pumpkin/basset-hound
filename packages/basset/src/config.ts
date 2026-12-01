// basset.yaml: the target, the repo, the browser profile, harness command templates and per-role settings.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';

export const ROLES = ['hunter', 'verifier', 'fixer'] as const;
export type Role = typeof ROLES[number];

export interface RoleConfig {
  harness: string; model: string; schedule: string;
  /** Extra text appended to the harness command (permission flags, allowed tools). */
  args: string;
  daily_cap: number; timeout_minutes: number;
}

export interface Config {
  /** Directory of basset.yaml; relative paths resolve against it. */
  dir: string;
  path: string | null;
  db: string; evidence_dir: string; state_dir: string;
  target: { base_url: string; start_urls: string[]; allowed_origins: string[]; inbox_url: string | null; test_recipients: string[] };
  repo: { path: string; base: string; remote: string; test_command: string; setup_command: string | null; pr_command: string } | null;
  browser: { profile: string; headless: boolean; mcp_command: string; channel: string; executable_path: string | null };
  webhook: string | null;
  harnesses: Record<string, string>;
  roles: Record<Role, RoleConfig>;
}

const DEFAULT_CAP: Record<Role, number> = { hunter: 4, verifier: 48, fixer: 8 };
const DEFAULT_SCHEDULE: Record<Role, string> = { hunter: '0 9,15 * * *', verifier: '*/30 * * * *', fixer: '0 * * * *' };
const DEFAULT_PR = 'gh pr create --draft --base {base} --head {branch} --title {title} --body-file {body_file}';
const DEFAULT_MCP = 'npx -y @playwright/mcp@0.0.86';

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? v as Raw : {});
const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`basset.yaml: "${name}" is required`);
  return v;
};
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/** Finds basset.yaml: an explicit path, then $BASSET_CONFIG, then ./basset.yaml. */
export function findConfig(explicit?: string): string | null {
  const given = explicit ?? process.env.BASSET_CONFIG;
  if (given && !existsSync(given)) throw new Error(`no config at ${given}`);
  const p = given ?? 'basset.yaml';
  return existsSync(p) ? resolve(p) : null;
}

export function parseConfig(text: string, path: string | null): Config {
  const raw = obj(parse(text));
  const dir = path ? dirname(path) : process.cwd();
  const at = (p: string) => resolve(dir, p);
  const t = obj(raw.target);
  const base = str(t.base_url, 'target.base_url').replace(/\/$/, '');
  const r = raw.repo ? obj(raw.repo) : null;
  const b = obj(raw.browser);
  const harnesses = Object.fromEntries(Object.entries(obj(raw.harnesses)).map(([k, v]) => [k, str(v, `harnesses.${k}`)]));
  const rolesRaw = obj(raw.roles);
  const roles = {} as Record<Role, RoleConfig>;
  for (const role of ROLES) {
    const rc = obj(rolesRaw[role]);
    const harness = typeof rc.harness === 'string' ? rc.harness : Object.keys(harnesses)[0];
    if (rolesRaw[role] && (!harness || !harnesses[harness])) throw new Error(`basset.yaml: roles.${role}.harness "${harness}" is not in harnesses`);
    roles[role] = {
      harness: harness ?? '', model: typeof rc.model === 'string' ? rc.model : '',
      schedule: typeof rc.schedule === 'string' ? rc.schedule : DEFAULT_SCHEDULE[role],
      args: typeof rc.args === 'string' ? rc.args : '',
      daily_cap: typeof rc.daily_cap === 'number' ? rc.daily_cap : DEFAULT_CAP[role],
      timeout_minutes: typeof rc.timeout_minutes === 'number' ? rc.timeout_minutes : 30,
    };
  }
  const stateDir = at(typeof raw.state_dir === 'string' ? raw.state_dir : '.basset');
  return {
    dir, path,
    db: at(typeof raw.db === 'string' ? raw.db : 'basset.db'),
    evidence_dir: at(typeof raw.evidence_dir === 'string' ? raw.evidence_dir : 'evidence'),
    state_dir: stateDir,
    target: {
      base_url: base,
      start_urls: strs(t.start_urls).length ? strs(t.start_urls).map((u) => new URL(u, base + '/').toString()) : [base + '/'],
      allowed_origins: strs(t.allowed_origins).length ? strs(t.allowed_origins) : [new URL(base).origin],
      inbox_url: typeof t.inbox_url === 'string' ? t.inbox_url.replace(/\/$/, '') : null,
      test_recipients: strs(t.test_recipients),
    },
    repo: r ? {
      path: at(str(r.path, 'repo.path')), base: typeof r.base === 'string' ? r.base : 'main',
      remote: typeof r.remote === 'string' ? r.remote : 'origin', test_command: str(r.test_command, 'repo.test_command'),
      setup_command: typeof r.setup_command === 'string' ? r.setup_command : null,
      pr_command: typeof r.pr_command === 'string' ? r.pr_command : DEFAULT_PR,
    } : null,
    browser: {
      profile: typeof b.profile === 'string' ? at(b.profile) : resolve(stateDir, 'profile'),
      headless: b.headless !== false,
      mcp_command: typeof b.mcp_command === 'string' ? b.mcp_command : DEFAULT_MCP,
      channel: typeof b.channel === 'string' ? b.channel : 'chrome',
      executable_path: typeof b.executable_path === 'string' ? b.executable_path : null,
    },
    webhook: typeof raw.webhook === 'string' ? raw.webhook : null,
    harnesses, roles,
  };
}

export function loadConfig(explicit?: string): Config {
  const path = findConfig(explicit);
  if (!path) throw new Error('no basset.yaml here; pass --config or set BASSET_CONFIG (see examples/basset.yaml)');
  return parseConfig(readFileSync(path, 'utf8'), path);
}

/** The db path for the agent CLI: $BASSET_DB, then the config's db, then ./basset.db. */
export function dbPath(explicit?: string): string {
  if (process.env.BASSET_DB) return resolve(process.env.BASSET_DB);
  const path = findConfig(explicit);
  return path ? parseConfig(readFileSync(path, 'utf8'), path).db : resolve('basset.db');
}
