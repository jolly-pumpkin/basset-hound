// Allowlist and denylist, enforced in code on every agent action (technical design, "Browser,
// detection and notification tooling" and "Environment safety"). Refusals are thrown as
// GuardRefusal; the MCP layer turns them into `refused: <code>` answers and audits them.
import type { Locator, Page } from 'playwright';
import { hostAllowed, routeMatches } from './util.ts';

export class GuardRefusal extends Error {
  readonly code: 'OFF_ALLOWLIST' | 'DENYLISTED_ROUTE' | 'DESTRUCTIVE';
  constructor(code: GuardRefusal['code'], message: string) { super(message); this.code = code; }
}

export interface GuardRules {
  baseUrl: string;
  allowedHosts: readonly string[];
  /** Active route patterns (target.denylist.routes plus active `denylist` rows). */
  deniedRoutes: readonly string[];
  /** Active selectors (target.denylist.selectors plus active `denylist` rows). */
  deniedSelectors: readonly string[];
}

export type GuardLog = (e: { action: string; target: string; code: string; reason: string }) => void;

export class Guard {
  readonly rules: GuardRules;
  readonly #log: GuardLog;
  constructor(rules: GuardRules, log: GuardLog = () => {}) { this.rules = rules; this.#log = log; }

  /** Resolves a path or URL against base_url and refuses off-host or denylisted targets. */
  checkNavigate(target: string): URL {
    let url: URL;
    try { url = new URL(target, this.rules.baseUrl); } catch {
      return this.#refuse('navigate', target, 'OFF_ALLOWLIST', 'not a valid URL or path');
    }
    if (!/^https?:$/.test(url.protocol) || !hostAllowed(url.host, this.rules.allowedHosts)) {
      return this.#refuse('navigate', target, 'OFF_ALLOWLIST', `host ${url.host || url.protocol} is not in allowed_hosts`);
    }
    const hit = this.rules.deniedRoutes.find((p) => routeMatches(p, url.pathname));
    if (hit) return this.#refuse('navigate', target, 'DENYLISTED_ROUTE', `route ${url.pathname} matches denylist entry ${hit}`);
    return url;
  }

  /**
   * Refuses when the element `selector` resolves to matches an active denylist selector, or sits
   * inside (or contains) such an element. Selectors are resolved by Playwright, so engine syntax
   * like `:has-text()` works in both lists.
   */
  async checkElement(page: Page, action: string, selector: string): Promise<Locator> {
    return this.checkLocator(page, action, page.locator(selector).first(), selector);
  }

  async checkLocator(page: Page, action: string, target: Locator, label: string): Promise<Locator> {
    const selector = label;
    const handle = await target.elementHandle({ timeout: 5000 }).catch(() => null);
    if (!handle) return target;      // nothing to act on; Playwright reports that itself
    for (const deny of this.rules.deniedSelectors) {
      const hits = await page.locator(deny).elementHandles().catch(() => []);
      for (const d of hits) {
        const related = await page.evaluate(([t, x]) => !!t && !!x && (t === x || x.contains(t) || t.contains(x)), [handle, d] as const);
        if (related) {
          await Promise.all(hits.map((h) => h.dispose()));
          await handle.dispose();
          this.#refuse(action, selector, 'DESTRUCTIVE', `element matches denylisted selector ${deny}`);
        }
      }
      await Promise.all(hits.map((h) => h.dispose()));
    }
    await handle.dispose();
    return target;
  }

  /** The URL a page is on must stay allowed (after redirects or link clicks). */
  checkLanded(page: Page): void {
    const url = new URL(page.url());
    if (url.protocol === 'about:') return;
    if (!hostAllowed(url.host, this.rules.allowedHosts)) {
      this.#refuse('landed', page.url(), 'OFF_ALLOWLIST', `navigation ended on ${url.host}, outside allowed_hosts`);
    }
  }

  #refuse(action: string, target: string, code: GuardRefusal['code'], reason: string): never {
    this.#log({ action, target, code, reason });
    throw new GuardRefusal(code, reason);
  }
}
