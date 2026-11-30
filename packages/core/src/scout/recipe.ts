// Which TargetAuth logs contexts in, and the bridge from active facts to the auth-recipe plugin.
// Plugins get no database handle, so when a login recipe goes active (or stops being active) the
// core writes the role's recipe, with placeholders only, into auth-recipe's key-value namespace.
import type { BassetConfig } from '../config/schema.ts';
import type { Db } from '../db/index.ts';
import { clearSessions } from '../auth/sessions.ts';
import { Facts, parseFactValue } from '../facts.ts';
import type { CoreContext } from '../jobs/types.ts';

export const AUTH_RECIPE = 'auth-recipe';
const KV = `plugin:${AUTH_RECIPE}:`;

/** The configured auth plugin, else auth-recipe (technical design: "a configured auth plugin still takes precedence"). */
export function authRef(config: BassetConfig): { plugin: string; options: Record<string, unknown> } {
  // target.session.login_timeout_s sets the per-step login wait of the built-in login plugins,
  // unless the user set timeout_ms on the plugin itself.
  const timeout_ms = config.target.session.login_timeout_s * 1000;
  const a = config.target.auth;
  if (!a) return { plugin: AUTH_RECIPE, options: { timeout_ms } };
  if (TIMEOUT_PLUGINS.has(a.plugin) && a.options.timeout_ms === undefined) return { plugin: a.plugin, options: { ...a.options, timeout_ms } };
  return a;
}
const TIMEOUT_PLUGINS = new Set([AUTH_RECIPE, 'auth-form-login']);

export interface RecipeValue {
  method: string;
  steps: { action: 'goto' | 'click' | 'type' | 'wait_for' | 'read_sink'; selector: string | null; value: string | null }[];
}

/**
 * Writes every account role's active login recipe (with its active logged-in check) into
 * auth-recipe's store, and removes roles that no longer have both. Returns the roles written.
 */
export function syncRecipes(db: Db, config: BassetConfig, onChanged?: (role: string) => void): string[] {
  const facts = new Facts(db);
  // Roles Basset creates accounts for log in through auth-recipe too (design addendum 49).
  const created = config.target.account_creation.enabled ? config.target.account_creation.roles : [];
  const roles = [...new Set([...config.target.accounts.map((a) => a.role), ...created])];
  const written: string[] = [];
  for (const role of roles) {
    const recipe = facts.activeOne('login_recipe', role, 'login');
    const check = facts.activeOne('logged_in_check', role, 'logged_in');
    const key = `${KV}recipe:${role}`;
    const before = db.repos.settings.get<string>(key);
    let after: string | null = null;
    if (recipe && check) {
      const r = parseFactValue<RecipeValue>(recipe);
      const c = parseFactValue<{ selector: string; path?: string }>(check);
      after = JSON.stringify({ steps: r.steps, logged_in_selector: c.selector, logged_in_path: c.path ?? '/' });
      db.repos.settings.set(key, after);
      written.push(role);
    } else db.repos.settings.delete(key);
    if (before !== after) onChanged?.(role);
  }
  db.repos.settings.set(`${KV}roles`, JSON.stringify(written));
  return written;
}

/**
 * syncRecipes for a running core: a role whose login recipe or logged-in check changed loses its
 * saved sessions (target.session.reuse), since they were made by the old login.
 */
export function syncLogin(ctx: Pick<CoreContext, 'db' | 'config' | 'log' | 'clock' | 'baseDir'>): string[] {
  const clear = ctx.config.target.session.reuse && authRef(ctx.config).plugin === AUTH_RECIPE;
  return syncRecipes(ctx.db, ctx.config, clear ? (role) => clearSessions(ctx, { role }) : undefined);
}
