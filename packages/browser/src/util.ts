/// <reference lib="dom" />
import type { Page } from 'playwright';

export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase();
  return allowed.some((a) => {
    const x = a.toLowerCase();
    return x === h || (!x.includes(':') && h.split(':')[0] === x);
  });
}

/** Glob for route patterns: `*` matches within a segment, `**` across segments. */
export function routeMatches(pattern: string, path: string): boolean {
  const re = '^' + pattern.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '/?$';
  return new RegExp(re).test(path);
}

export function pathOf(url: string): string {
  try { return new URL(url).pathname; } catch { return url; }
}

/**
 * Nearest stable selector for an element (technical design, "Fingerprints"): its test ID,
 * else role + accessible name, else a short CSS path. Runs in the page.
 */
export const STABLE_SELECTOR_FN = `(el) => {
  const tid = (e) => e && e.getAttribute && (e.getAttribute('data-testid') || e.getAttribute('data-test-id'));
  for (let e = el; e && e !== document.body; e = e.parentElement) { const t = tid(e); if (t) return '[data-testid="' + t + '"]'; }
  const role = el.getAttribute('role') || ({ A: 'link', BUTTON: 'button', INPUT: 'textbox', SELECT: 'combobox', TEXTAREA: 'textbox', IMG: 'img', H1: 'heading', H2: 'heading' })[el.tagName] || null;
  const label = (el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].textContent) || el.getAttribute('alt') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
  if (role && label) return 'role=' + role + '[name="' + label + '"]';
  const parts = [];
  for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
    let s = e.tagName.toLowerCase();
    if (e.id) { s += '#' + e.id; parts.unshift(s); break; }
    const cls = [...e.classList].slice(0, 2).join('.');
    if (cls) s += '.' + cls;
    parts.unshift(s);
  }
  return parts.join(' > ');
}`;

export async function stableSelector(page: Page, selector: string): Promise<string> {
  return page.locator(selector).first().evaluate(new Function(`return ${STABLE_SELECTOR_FN}`)() as (el: Element) => string);
}

export function now(): string { return new Date().toISOString(); }

export function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

const trackers = new WeakMap<Page, { inflight: Set<unknown>; last: number }>();

/** Starts counting a page's in-flight requests (idempotent). */
export function trackNetwork(page: Page): void {
  if (trackers.has(page)) return;
  const t = { inflight: new Set<unknown>(), last: Date.now() };
  trackers.set(page, t);
  page.on('request', (r) => { t.inflight.add(r); t.last = Date.now(); });
  const done = (r: unknown) => { t.inflight.delete(r); t.last = Date.now(); };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
}

/**
 * Waits until the page has had no request in flight for `quietMs`, or `timeoutMs` passes.
 * (Playwright's 'networkidle' load state is sticky after the first load, so it cannot tell when
 * the requests an action started have finished.)
 */
export async function networkQuiet(page: Page, timeoutMs = 5000, quietMs = 500): Promise<boolean> {
  trackNetwork(page);
  const t = trackers.get(page)!;
  const deadline = Date.now() + timeoutMs;
  await sleep(50);
  while (Date.now() < deadline) {
    if (t.inflight.size === 0 && Date.now() - t.last >= quietMs) return true;
    await sleep(50);
  }
  return false;
}
