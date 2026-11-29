// auth-recipe: replays the scout's verified login recipe (technical design, "Where notes live";
// the default TargetAuth when target.auth is not configured). A configured auth plugin takes
// precedence. The core writes each account role's ACTIVE login_recipe and logged_in_check facts
// into this plugin's key-value store (placeholders only); this plugin fills {{account.username}},
// {{account.password}} and {{account.email}} from the TestAccount at replay time. Recipes that need
// a message sink ({{sink.*}}, read_sink) or {{totp}} cannot be replayed here: use an auth plugin.
import { z, type BrowserContext, type Page, type PluginContext, type TargetAuth, type TestAccount } from '@basset/plugin-api';

export const authRecipeOptions = z.strictObject({
  timeout_ms: z.number().int().positive().default(15_000),
});

/** What the core stores under `recipe:<account role>` (JSON). */
export interface StoredRecipe {
  steps: { action: 'goto' | 'click' | 'type' | 'wait_for' | 'read_sink'; selector: string | null; value: string | null }[];
  logged_in_selector: string;
  /** The page where code saw the logged-in check while verifying the recipe. */
  logged_in_path?: string;
}

export const recipeKey = (role: string) => `recipe:${role}`;
export const ROLES_KEY = 'roles';

interface RecipePage extends Page {
  context(): { newPage(): Promise<RecipePage> };
  goto(url: string): Promise<unknown>;
  fill(selector: string, value: string, o?: { timeout?: number }): Promise<void>;
  click(selector: string, o?: { timeout?: number }): Promise<void>;
  waitForSelector(selector: string, o: { timeout: number; state?: 'visible' }): Promise<unknown>;
  waitForLoadState(state: 'networkidle', o: { timeout: number }): Promise<void>;
  locator(selector: string): { first(): { isVisible(): Promise<boolean>; waitFor(o: { state: 'visible'; timeout: number }): Promise<void> } };
  close(): Promise<void>;
}

export class RecipeError extends Error {}

function fill(value: string, account: TestAccount): string {
  return value.replace(/\{\{\s*([a-z_.]+)\s*\}\}/g, (m, n: string) => {
    if (n === 'account.username') return account.username;
    if (n === 'account.password') return account.password;
    if (n === 'account.email' && account.email) return account.email;
    throw new RecipeError(`auth-recipe cannot fill ${m} (it has no message sink or TOTP seed); configure target.auth instead`);
  });
}

export class AuthRecipe implements TargetAuth {
  readonly #o: z.output<typeof authRecipeOptions>;
  readonly #kv: PluginContext['kv'];
  #lastRole: string | null = null;

  constructor(o: z.output<typeof authRecipeOptions>, ctx: PluginContext) {
    this.#o = o;
    this.#kv = ctx.kv;
  }

  async #recipe(role: string): Promise<StoredRecipe> {
    const raw = await this.#kv.get(recipeKey(role));
    if (!raw) throw new RecipeError(`auth-recipe: no verified login recipe for account role '${role}'; run \`basset scout --role ${role}\` (or configure target.auth)`);
    return JSON.parse(raw) as StoredRecipe;
  }

  async login(ctx: BrowserContext, account: TestAccount): Promise<void> {
    const r = await this.#recipe(account.role);
    this.#lastRole = account.role;
    const page = (await ctx.newPage()) as RecipePage;
    const timeout = this.#o.timeout_ms;
    try {
      for (const s of r.steps) {
        switch (s.action) {
          case 'goto': await page.goto(s.value ?? '/'); break;
          case 'click': await page.click(s.selector!, { timeout }); break;
          case 'type': await page.fill(s.selector!, fill(s.value ?? '', account), { timeout }); break;
          case 'wait_for': await page.waitForSelector(s.selector!, { timeout, state: 'visible' }); break;
          case 'read_sink': throw new RecipeError('auth-recipe cannot replay a read_sink step (no message sink); configure target.auth instead');
        }
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      }
      await page.locator(r.logged_in_selector).first().waitFor({ state: 'visible', timeout }).catch(() => {});
      if (!(await page.locator(r.logged_in_selector).first().isVisible())) {
        throw new RecipeError(`auth-recipe: login as ${account.id} did not reach the logged-in check (${r.logged_in_selector})`);
      }
    } finally {
      await page.close();
    }
  }

  async isLoggedIn(page: Page): Promise<boolean> {
    const roles = this.#lastRole ? [this.#lastRole] : (JSON.parse((await this.#kv.get(ROLES_KEY)) ?? '[]') as string[]);
    for (const role of roles) {
      const raw = await this.#kv.get(recipeKey(role));
      if (!raw) continue;
      const r = JSON.parse(raw) as StoredRecipe;
      const p = page as RecipePage;
      if (await p.locator(r.logged_in_selector).first().isVisible()) return true;
      // The check may live on one page only (where it was verified): look there in a fresh tab.
      if (typeof p.context !== 'function') continue;
      const probe = await p.context().newPage();
      try {
        await probe.goto(r.logged_in_path ?? '/');
        if (await probe.locator(r.logged_in_selector).first().isVisible()) return true;
      } finally { await probe.close(); }
    }
    return false;
  }
}
