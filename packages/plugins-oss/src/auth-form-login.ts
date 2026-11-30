// auth-form-login: logs a browser context in through a username + password form.
import { z, type BrowserContext, type Page, type TargetAuth, type TestAccount } from '@basset/plugin-api';

export const authFormLoginOptions = z.strictObject({
  login_path: z.string().default('/login'),
  username_selector: z.string().default('input[autocomplete="username"], input[name="username"], input[type="email"]'),
  password_selector: z.string().default('input[type="password"]'),
  submit_selector: z.string().default('button[type="submit"], input[type="submit"]'),
  /** Optional selector that only shows when signed in; otherwise "not on the login path" counts. */
  logged_in_selector: z.string().nullable().default(null),
  timeout_ms: z.number().int().positive().default(15_000),
});

/** The Playwright Page methods this plugin uses (plugin-api keeps Page structural). */
interface FormPage extends Page {
  goto(url: string): Promise<unknown>;
  fill(selector: string, value: string, opts?: { timeout?: number }): Promise<void>;
  click(selector: string, opts?: { timeout?: number }): Promise<void>;
  waitForURL(test: (url: URL) => boolean, opts: { timeout: number }): Promise<void>;
  locator(selector: string): { first(): { isVisible(): Promise<boolean> } };
  close(): Promise<void>;
}

export class FormLogin implements TargetAuth {
  readonly #o: z.output<typeof authFormLoginOptions>;
  constructor(o: z.output<typeof authFormLoginOptions>) { this.#o = o; }

  async login(ctx: BrowserContext, account: TestAccount): Promise<void> {
    const page = (await ctx.newPage()) as FormPage;
    try {
      const timeout = this.#o.timeout_ms;
      await page.goto(this.#o.login_path);
      await page.fill(this.#o.username_selector, account.username, { timeout });
      await page.fill(this.#o.password_selector, account.password, { timeout });
      await page.click(this.#o.submit_selector, { timeout });
      await page.waitForURL((u) => !u.pathname.startsWith(this.#o.login_path), { timeout });
      if (!(await this.isLoggedIn(page))) throw new Error(`auth-form-login: login as ${account.id} failed`);
    } finally {
      await page.close();
    }
  }

  async isLoggedIn(page: Page): Promise<boolean> {
    const p = page as FormPage;
    if (this.#o.logged_in_selector) return p.locator(this.#o.logged_in_selector).first().isVisible();
    return !new URL(p.url()).pathname.startsWith(this.#o.login_path);
  }
}
