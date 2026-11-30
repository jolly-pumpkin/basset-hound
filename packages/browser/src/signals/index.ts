/// <reference lib="dom" />
// Hard signal collectors (technical design, "Hard signal collectors", browser/signals/*), always
// on. Each produces RawFindings with evidence IDs; the hub keeps them all for the job and hands
// out the ones collected since the last browser.signals() call.
import { request as pwRequest, type APIRequestContext, type Page } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import type { EvidenceWriter, RawFinding, Step } from '../types.ts';
import { hostAllowed, networkQuiet, pathOf, routeMatches, STABLE_SELECTOR_FN } from '../util.ts';

export interface SignalConfig {
  baseUrl: string;
  allowedHosts: readonly string[];
  /** crawl.ignore.console: substrings. */
  ignoreConsole: readonly string[];
  /** crawl.ignore.network_hosts. */
  ignoreNetworkHosts: readonly string[];
  /** target.expected_status: path -> allowed status codes. */
  expectedStatus: Record<string, number[]>;
  /** Denylisted routes: never requested by the link checker. */
  deniedRoutes: readonly string[];
  /** Width for the phone-width overflow check. */
  phoneWidth?: number;
  /**
   * false: skip the per-navigation checks (dead links, accessibility, overflow). For replays that
   * hunt no bugs, such as the core replaying an account creation recipe. Default true.
   */
  pageChecks?: boolean;
}

export interface SignalContext {
  cfg: SignalConfig;
  evidence: EvidenceWriter;
  /** Recorded steps so far (a BrowserSession binds its own). */
  steps?: () => Step[];
}

function expected(cfg: SignalConfig, path: string, status: number): boolean {
  return Object.entries(cfg.expectedStatus).some(([p, codes]) => routeMatches(p, path) && codes.includes(status));
}

export class SignalHub {
  readonly all: RawFinding[] = [];
  #cursor = 0;
  readonly #seen = new Set<string>();
  readonly #routesChecked = new Set<string>();
  readonly #linksChecked = new Set<string>();
  #ctx: SignalContext;
  readonly #pending: Promise<unknown>[] = [];
  #api: APIRequestContext | null = null;

  constructor(ctx: SignalContext) { this.#ctx = ctx; }

  /** A BrowserSession routes signal evidence through itself and supplies its steps. */
  bind(o: { steps: () => Step[]; evidence: EvidenceWriter }): void { this.#ctx = { ...this.#ctx, ...o }; }

  /** Signals collected since the last call (browser.signals()). */
  drain(): RawFinding[] {
    const out = this.all.slice(this.#cursor);
    this.#cursor = this.all.length;
    return out;
  }

  async settle(): Promise<void> { while (this.#pending.length) await this.#pending.shift(); }

  async close(): Promise<void> { await this.settle(); await this.#api?.dispose(); }

  #add(key: string, f: Omit<RawFinding, 'steps' | 'source'>) {
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    this.all.push({ ...f, source: 'signal', steps: this.#ctx.steps?.().slice() ?? [] });
  }

  #track<T>(p: Promise<T>): void { this.#pending.push(p.catch(() => undefined)); }

  /** console + network collectors listen for the page's whole life. */
  attach(page: Page): void {
    const { cfg, evidence } = this.#ctx;
    const onConsoleError = (text: string, location: string | null) => {
      if (cfg.ignoreConsole.some((s) => text.includes(s))) return;
      const path = pathOf(page.url());
      this.#track((async () => {
        const id = await evidence.save({ kind: 'console', name: 'console.json', mime: 'application/json',
          data: JSON.stringify({ level: 'error', text, location, url: page.url() }, null, 2), caption: `console error on ${path}` });
        this.#add(`console:${path}:${text}`, {
          kind: 'console_error', title: `Console error on ${path}`, observed: text.slice(0, 2000), expected: null, path,
          signature: text, signatureType: 'message', evidenceIds: [id], severity: null,
        });
      })());
    };
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const loc = m.location();
      onConsoleError(m.text(), loc?.url ? `${loc.url}:${loc.lineNumber}` : null);
    });
    page.on('pageerror', (e) => onConsoleError(`${e.name}: ${e.message}`, null));

    const onNetwork = (method: string, url: string, status: number | null, failure: string | null) => {
      let u: URL;
      try { u = new URL(url); } catch { return; }
      if (cfg.ignoreNetworkHosts.some((h) => hostAllowed(u.host, [h]))) return;
      if (status !== null && expected(cfg, u.pathname, status)) return;
      const pagePath = pathOf(page.url());
      this.#track((async () => {
        const id = await evidence.save({ kind: 'network', name: 'network.json', mime: 'application/json',
          data: JSON.stringify({ method, url, status, failure, page: page.url() }, null, 2),
          caption: `${method} ${u.pathname} ${status ?? failure}` });
        this.#add(`network:${method}:${u.host}${u.pathname}:${status ?? failure}`, {
          kind: 'network_error', title: `${method} ${u.pathname} ${status !== null ? `returned ${status}` : `failed (${failure})`}`,
          observed: `${method} ${url} -> ${status ?? failure} (on ${pagePath})`, expected: 'a successful response',
          path: pagePath, signature: `${method} ${u.pathname} ${status ?? 'failed'}`, signatureType: 'url', evidenceIds: [id], severity: null,
        });
      })());
    };
    page.on('response', (r) => { if (r.status() >= 400) onNetwork(r.request().method(), r.url(), r.status(), null); });
    page.on('requestfailed', (r) => {
      const err = r.failure()?.errorText ?? 'failed';
      // Requests the allowlist blocked, and requests cancelled by navigation, are not app errors.
      if (/ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/.test(err)) return;
      onNetwork(r.method(), r.url(), null, err);
    });
  }

  /** Run after each navigation: dead links (every time), accessibility and overflow (per new route). */
  async afterNavigation(page: Page): Promise<void> {
    await page.waitForLoadState('load', { timeout: 5000 }).catch(() => {});
    await networkQuiet(page, 5000);
    if (this.#ctx.cfg.pageChecks === false) { await this.settle(); return; }
    await this.#deadLinks(page);
    const path = pathOf(page.url());
    if (!this.#routesChecked.has(path)) {
      this.#routesChecked.add(path);
      await this.#accessibility(page, path);
      await this.#overflow(page, path);
    }
    await this.settle();
  }

  async #deadLinks(page: Page): Promise<void> {
    const { cfg, evidence } = this.#ctx;
    const origin = new URL(cfg.baseUrl).origin;
    const links = await page.$$eval('a[href]', (as) => as.map((a) => ({ href: (a as HTMLAnchorElement).href, text: (a.textContent ?? '').trim().slice(0, 80) })));
    // Cookie-less requests: link checking must never act as the signed-in account (no /logout side effects).
    this.#api ??= await pwRequest.newContext({ baseURL: origin, maxRedirects: 0 });
    for (const l of links) {
      let u: URL;
      try { u = new URL(l.href); } catch { continue; }
      if (u.origin !== origin || u.hash && u.pathname === new URL(page.url()).pathname) continue;
      const key = u.pathname + u.search;
      if (this.#linksChecked.has(key)) continue;
      this.#linksChecked.add(key);
      if (cfg.deniedRoutes.some((p) => routeMatches(p, u.pathname))) continue;
      let status: number;
      try {
        status = (await this.#api.head(key, { timeout: 10_000 })).status();
        if (status === 405 || status === 501) status = (await this.#api.get(key, { timeout: 10_000 })).status();
      } catch { status = 0; }
      if ((status >= 200 && status < 400) || expected(cfg, u.pathname, status)) continue;
      const pagePath = pathOf(page.url());
      const id = await evidence.save({ kind: 'network', name: 'dead-link.json', mime: 'application/json',
        data: JSON.stringify({ link: l.href, text: l.text, status, page: page.url() }, null, 2), caption: `dead link ${u.pathname} (${status})` });
      this.#add(`dead:${u.pathname}`, {
        kind: 'dead_link', title: `Link "${l.text || u.pathname}" on ${pagePath} is broken (${status || 'no response'})`,
        observed: `HEAD ${u.pathname} -> ${status || 'no response'}`, expected: 'a 2xx or 3xx response', path: pagePath,
        signature: u.pathname, signatureType: 'url', evidenceIds: [id], severity: null,
      });
    }
  }

  async #accessibility(page: Page, path: string): Promise<void> {
    const { evidence } = this.#ctx;
    const res = await new AxeBuilder({ page }).analyze().catch(() => null);
    if (!res) return;
    for (const v of res.violations.filter((x) => x.impact === 'serious' || x.impact === 'critical')) {
      const target = v.nodes[0]?.target?.[0];
      const sel = typeof target === 'string'
        ? await page.locator(target).first().evaluate(new Function(`return ${STABLE_SELECTOR_FN}`)() as (el: Element) => string).catch(() => target)
        : v.id;
      const id = await evidence.save({ kind: 'dom', name: `axe-${v.id}.json`, mime: 'application/json',
        data: JSON.stringify({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, nodes: v.nodes.map((n) => ({ target: n.target, html: n.html.slice(0, 500) })) }, null, 2),
        caption: `axe ${v.id} (${v.impact}) on ${path}` });
      this.#add(`axe:${path}:${v.id}:${sel}`, {
        kind: 'a11y_violation', title: `${v.help} (${v.id}) on ${path}`, observed: `${v.nodes.length} element(s): ${v.description}`,
        expected: v.help, path, signature: `${v.id} ${sel}`, signatureType: 'selector', evidenceIds: [id],
        severity: v.impact === 'critical' ? 'major' : 'minor',
      });
    }
  }

  async #overflow(page: Page, path: string): Promise<void> {
    const { cfg, evidence } = this.#ctx;
    const phone = cfg.phoneWidth ?? 375;
    const vp = page.viewportSize();
    const resized = vp && vp.width !== phone;
    if (resized) { await page.setViewportSize({ width: phone, height: vp.height }); await page.waitForTimeout(200); }
    try {
      const hits = await page.evaluate(`(${OVERFLOW_SCRIPT})(${STABLE_SELECTOR_FN})`) as { what: string; selector: string; detail: string }[];
      if (!hits.length) return;
      const shot = await evidence.save({ kind: 'screenshot', name: `overflow-${phone}.png`, mime: 'image/png',
        data: await page.screenshot({ fullPage: true }), caption: `${path} at ${phone} px` });
      for (const h of hits) {
        const json = await evidence.save({ kind: 'dom', name: 'overflow.json', mime: 'application/json',
          data: JSON.stringify({ ...h, width: phone, url: page.url() }, null, 2), caption: h.detail });
        this.#add(`overflow:${path}:${h.what}:${h.selector}`, {
          kind: 'overflow', title: `${h.detail} at ${phone} px on ${path}`, observed: h.detail, expected: 'content fits the viewport',
          path, signature: h.selector, signatureType: 'selector', evidenceIds: [shot, json], severity: null,
        });
      }
    } finally {
      if (resized) await page.setViewportSize(vp);
    }
  }
}

/**
 * In-page overflow check (technical design): elements whose scrollWidth > clientWidth with
 * overflow hidden and visible text; document horizontal scroll; overlapping interactive elements.
 */
export const OVERFLOW_SCRIPT = `(stable) => {
  const out = [];
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0; };
  for (const el of document.body.querySelectorAll('*')) {
    if (!visible(el)) continue;
    const s = getComputedStyle(el);
    const hidden = ['hidden', 'clip'].includes(s.overflowX) || (s.overflow === 'hidden');
    const text = (el.textContent || '').trim();
    if (hidden && text && el.scrollWidth > el.clientWidth + 1) {
      out.push({ what: 'clipped', selector: stable(el), detail: 'Text is cut off (' + el.scrollWidth + ' px of content in ' + el.clientWidth + ' px)' });
    }
  }
  const doc = document.documentElement;
  if (doc.scrollWidth > doc.clientWidth + 1) {
    out.push({ what: 'hscroll', selector: 'document', detail: 'The page scrolls sideways (' + doc.scrollWidth + ' px wide in a ' + doc.clientWidth + ' px viewport)' });
  }
  const inter = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link]')].filter(visible);
  const boxes = inter.map((el) => [el, el.getBoundingClientRect()]);
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const [a, ra] = boxes[i]; const [b, rb] = boxes[j];
    if (a.contains(b) || b.contains(a)) continue;
    const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
    const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
    if (w > 2 && h > 2) out.push({ what: 'overlap', selector: stable(a) + ' & ' + stable(b), detail: 'Interactive elements overlap' });
  }
  return out;
}`;
