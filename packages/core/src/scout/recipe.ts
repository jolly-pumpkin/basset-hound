// Which TargetAuth logs contexts in, and the bridge from active facts to the auth-recipe plugin.
// Plugins get no database handle, so when a login recipe goes active (or stops being active) the
// core writes the role's recipe, with placeholders only, into auth-recipe's key-value namespace.
import type { BassetConfig } from '../config/schema.ts';
import type { Db } from '../db/index.ts';
import { Facts, parseFactValue } from '../facts.ts';

export const AUTH_RECIPE = 'auth-recipe';
const KV = `plugin:${AUTH_RECIPE}:`;

/** The configured auth plugin, else auth-recipe (technical design: "a configured auth plugin still takes precedence"). */
export function authRef(config: BassetConfig): { plugin: string; options: Record<string, unknown> } {
  return config.target.auth ?? { plugin: AUTH_RECIPE, options: {} };
}

export interface RecipeValue {
  method: string;
  steps: { action: 'goto' | 'click' | 'type' | 'wait_for' | 'read_sink'; selector: string | null; value: string | null }[];
}

/**
 * Writes every account role's active login recipe (with its active logged-in check) into
 * auth-recipe's store, and removes roles that no longer have both. Returns the roles written.
 */
export function syncRecipes(db: Db, config: BassetConfig): string[] {
  const facts = new Facts(db);
  const roles = [...new Set(config.target.accounts.map((a) => a.role))];
  const written: string[] = [];
  for (const role of roles) {
    const recipe = facts.activeOne('login_recipe', role, 'login');
    const check = facts.activeOne('logged_in_check', role, 'logged_in');
    const key = `${KV}recipe:${role}`;
    if (recipe && check) {
      const r = parseFactValue<RecipeValue>(recipe);
      const c = parseFactValue<{ selector: string; path?: string }>(check);
      db.repos.settings.set(key, JSON.stringify({ steps: r.steps, logged_in_selector: c.selector, logged_in_path: c.path ?? '/' }));
      written.push(role);
    } else db.repos.settings.delete(key);
  }
  db.repos.settings.set(`${KV}roles`, JSON.stringify(written));
  return written;
}
