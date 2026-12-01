// `basset login`: opens the browser profile visibly so a human signs in once (SSO included).
// The agents get a copy of this profile on every run; they never log in themselves.
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import type { Config } from './config.ts';

export async function login(cfg: Config, opts: { url?: string; headless?: boolean } = {}): Promise<void> {
  mkdirSync(cfg.browser.profile, { recursive: true });
  // The same browser as the MCP server: Chrome and Chromium cannot read each other's saved cookies on macOS.
  const ctx = await chromium.launchPersistentContext(cfg.browser.profile, {
    headless: opts.headless ?? false, viewport: null,
    ...(cfg.browser.executable_path ? { executablePath: cfg.browser.executable_path }
      : cfg.browser.channel === 'chromium' ? {} : { channel: cfg.browser.channel }),
  });
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await page.goto(opts.url ? new URL(opts.url, cfg.target.base_url + '/').toString() : cfg.target.base_url);
  process.stderr.write(`Sign in to ${cfg.target.base_url} in the browser window, then close the window.\n`
    + `The session is kept in ${cfg.browser.profile}.\n`);
  await new Promise<void>((done) => ctx.on('close', () => done()));
}
