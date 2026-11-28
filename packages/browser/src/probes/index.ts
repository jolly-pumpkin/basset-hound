/// <reference lib="dom" />
// Timing probes (technical design, "Timing probes", browser/probes/*), no model, run on pinned
// flows. Each probe opens the flow's start page, finds the submit buttons of its forms (skipping
// denylisted controls), and applies one method:
//   double submit   dblclick, and two clicks 50 ms apart -> two identical non-GET requests both 2xx
//   slow network    Slow 3G + API responses delayed 3 s -> spinner after 30 s, or stale value after save
//   back and refresh goBack() and reload() after submit -> the form resubmits, or the confirmation changes
//   two tabs        same form in two pages, save both -> the second silently overwrites the first
import type { BrowserContext, Locator, Page, Request } from 'playwright';
import type { TestAccount } from '@basset/plugin-api';
import type { Guard } from '../guard.ts';
import type { EvidenceWriter, ProbeKind, RawFinding, Step } from '../types.ts';
import { networkQuiet, now, pathOf, sleep, STABLE_SELECTOR_FN, trackNetwork } from '../util.ts';

export const PROBE_KINDS: readonly ProbeKind[] = ['double_submit', 'slow_network', 'back_refresh', 'two_tabs'];

export interface ProbeContext {
  context: BrowserContext;
  page: Page;
  guard: Guard;
  evidence: EvidenceWriter;
  account?: TestAccount;
  /** Milliseconds a spinner may stay up (30 s per the design; tests may lower it). */
  spinnerLimitMs?: number;
}

export interface Flow { id: string; start: string; task?: string }

const SUBMITS = 'form button[type="submit"], form input[type="submit"], form button:not([type])';
const stableFn = new Function(`return ${STABLE_SELECTOR_FN}`)() as (el: Element) => string;

class Recorder {
  readonly steps: Step[] = [];
  #n = 0;
  readonly page: () => Page;
  constructor(page: () => Page) { this.page = page; }
  add(action: Step['action'], target?: string, value?: string) {
    this.steps.push({ n: ++this.#n, action, target, value, url: this.page().url(), at: now() });
  }
}

interface NonGet { method: string; url: string; body: string | null; status: number | null }

function watchNonGet(page: Page): { list: NonGet[]; stop(): void } {
  const list: NonGet[] = [];
  const byReq = new Map<Request, NonGet>();
  const onReq = (r: Request) => {
    if (r.method() === 'GET' || r.method() === 'HEAD' || r.method() === 'OPTIONS') return;
    const e = { method: r.method(), url: r.url(), body: r.postData(), status: null };
    byReq.set(r, e); list.push(e);
  };
  const onRes = (res: import('playwright').Response) => { const e = byReq.get(res.request()); if (e) e.status = res.status(); };
  page.on('request', onReq); page.on('response', onRes);
  return { list, stop() { page.off('request', onReq); page.off('response', onRes); } };
}

async function idle(page: Page, ms = 5000) {
  await page.waitForLoadState('load', { timeout: ms }).catch(() => {});
  await networkQuiet(page, ms);
}

async function open(ctx: ProbeContext, page: Page, start: string, rec: Recorder) {
  trackNetwork(page);
  const url = ctx.guard.checkNavigate(start);
  await page.goto(url.href);
  rec.add('navigate', url.pathname);
  await idle(page);
}

/** Fields of the form that owns `submit`, changed to fresh test values (sink address for emails). */
async function changeForm(page: Page, submit: Locator, account: TestAccount | undefined, rec: Recorder, tag: string, only?: number) {
  const form = submit.locator('xpath=ancestor::form[1]');
  const fields = form.locator('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]), textarea, select');
  const n = await fields.count();
  for (let i = 0; i < n; i++) {
    if (only !== undefined && i !== only) continue;
    const f = fields.nth(i);
    if (!(await f.isVisible()) || !(await f.isEditable())) continue;
    const name = await f.evaluate(stableFn);
    if (await f.evaluate((el) => el.tagName === 'SELECT')) {
      const opts = await f.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
      const cur = await f.inputValue();
      const next = opts.find((o) => o !== cur && o !== '');
      if (next !== undefined) { await f.selectOption(next); rec.add('select', name, next); }
      continue;
    }
    const type = (await f.getAttribute('type')) ?? 'text';
    const cur = await f.inputValue();
    const value = type === 'email' ? (account?.email ?? 'probe@sink.test')
      : type === 'number' ? String(Number(cur || '0') + 1)
      : cur ? `${cur} ${tag}` : `Basset probe ${tag}`;
    await f.fill(value);
    rec.add('type', name, value);
  }
}

async function submits(ctx: ProbeContext, page: Page): Promise<Locator[]> {
  const all = page.locator(SUBMITS);
  const out: Locator[] = [];
  for (let i = 0; i < await all.count(); i++) {
    const b = all.nth(i);
    if (!(await b.isVisible())) continue;
    try { await ctx.guard.checkLocator(page, 'probe click', b, await b.evaluate(stableFn)); } catch { continue; }
    out.push(b);
  }
  return out;
}

async function finding(ctx: ProbeContext, page: Page, f: { kind: ProbeKind; title: string; observed: string; expected: string; selector: string; data: unknown; steps: Step[] }): Promise<RawFinding> {
  const shot = await ctx.evidence.save({ kind: 'screenshot', name: `${f.kind}.png`, mime: 'image/png', data: await page.screenshot({ fullPage: true }), caption: f.title });
  const json = await ctx.evidence.save({ kind: 'network', name: `${f.kind}.json`, mime: 'application/json', data: JSON.stringify(f.data, null, 2), caption: `${f.kind} probe details` });
  return { source: 'probe', kind: f.kind, title: f.title, observed: f.observed, expected: f.expected, path: pathOf(page.url()),
    signature: f.selector, signatureType: 'selector', evidenceIds: [shot, json], steps: f.steps, severity: null };
}

function duplicatePairs(list: NonGet[]): NonGet[][] {
  const groups = new Map<string, NonGet[]>();
  for (const r of list) { const k = `${r.method} ${r.url} ${r.body ?? ''}`; groups.set(k, [...(groups.get(k) ?? []), r]); }
  return [...groups.values()].filter((g) => g.filter((r) => r.status !== null && r.status >= 200 && r.status < 300).length >= 2);
}

// ---------------------------------------------------------------------------------------------

async function doubleSubmit(ctx: ProbeContext, flow: Flow): Promise<RawFinding[]> {
  const out: RawFinding[] = [];
  const page = ctx.page;
  await open(ctx, page, flow.start, new Recorder(() => page));
  const count = (await submits(ctx, page)).length;
  for (let i = 0; i < count; i++) {
    for (const method of ['dblclick', 'two clicks 50 ms apart'] as const) {
      const rec = new Recorder(() => page);
      await open(ctx, page, flow.start, rec);
      const b = (await submits(ctx, page))[i];
      if (!b) continue;
      const sel = await b.evaluate(stableFn);
      await changeForm(page, b, ctx.account, rec, 'double');
      const w = watchNonGet(page);
      if (method === 'dblclick') { await b.dblclick({ timeout: 5000 }).catch(() => {}); rec.add('click', sel, 'dblclick'); }
      else {
        await b.click({ timeout: 5000 }).catch(() => {}); await sleep(50);
        await b.click({ timeout: 2000 }).catch(() => {}); rec.add('click', sel, 'twice, 50 ms apart');
      }
      await idle(page, 8000); await sleep(500);
      w.stop();
      const dups = duplicatePairs(w.list);
      if (dups.length) {
        const d = dups[0]!;
        out.push(await finding(ctx, page, { kind: 'double_submit', selector: sel, steps: rec.steps,
          title: `Submitting twice sends two ${d[0]!.method} ${pathOf(d[0]!.url)} requests`,
          observed: `${method} on ${sel} sent ${d.length} identical ${d[0]!.method} ${pathOf(d[0]!.url)} requests, all answered ${d.map((x) => x.status).join(', ')}`,
          expected: 'one request per submit (button disabled while saving, or the server deduplicates)', data: { method, requests: w.list } }));
        break;
      }
    }
  }
  return out;
}

const SLOW_3G = { offline: false, latency: 2000, downloadThroughput: (500 * 1024) / 8 * 0.8, uploadThroughput: (500 * 1024) / 8 * 0.8 };

/** Visible text outside status and alert regions, with form control values left out. */
async function shownState(page: Page): Promise<string> {
  return page.evaluate(() => {
    const root = (document.querySelector('main') ?? document.body).cloneNode(true) as HTMLElement;
    root.querySelectorAll('[role=status],[role=alert],select,input,textarea,script,style').forEach((e: Element) => e.remove());
    return (root.textContent ?? '').replace(/\s+/g, ' ').trim();
  });
}

async function spinnerVisible(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const vis = (e: Element) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    if ([...document.querySelectorAll('[aria-busy=true],[role=progressbar],.spinner')].some(vis)) return true;
    return [...document.querySelectorAll('[role=status]')].some((e) => vis(e) && /loading|saving|please wait/i.test(e.textContent ?? ''));
  });
}

interface SaveRun { spinner: boolean; elapsedMs: number; navigated: boolean; before: string; after: string; steps: Step[]; selector: string }

/** One change + save of submit #i, optionally on Slow 3G with API responses delayed 3 s. */
async function saveOnce(ctx: ProbeContext, flow: Flow, i: number, throttled: boolean): Promise<SaveRun | null> {
  const page = ctx.page;
  const limit = ctx.spinnerLimitMs ?? 30_000;
  const rec = new Recorder(() => page);
  await open(ctx, page, flow.start, rec);
  const b = (await submits(ctx, page))[i];
  if (!b) return null;
  const selector = await b.evaluate(stableFn);
  await changeForm(page, b, ctx.account, rec, 'slow');
  const startPath = pathOf(page.url());
  let cdp: import('playwright').CDPSession | null = null;
  const delay = async (route: import('playwright').Route) => {
    const t = route.request().resourceType();
    if (t !== 'fetch' && t !== 'xhr') return route.fallback();
    const res = await route.fetch().catch(() => null);
    await sleep(3000);
    return res ? route.fulfill({ response: res }).catch(() => {}) : route.abort().catch(() => {});
  };
  if (throttled) {
    cdp = await ctx.context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', SLOW_3G);
    await page.route('**/*', delay);
  }
  const t0 = Date.now();
  await b.click({ timeout: 10_000 }).catch(() => {});
  rec.add('click', selector);
  await idle(page, limit + 5000);
  let spinner = await spinnerVisible(page);
  if (spinner) { await sleep(Math.max(0, limit - (Date.now() - t0))); spinner = await spinnerVisible(page); }
  const elapsedMs = Date.now() - t0;
  if (throttled) {
    await page.unroute('**/*', delay);
    await cdp!.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await cdp!.detach().catch(() => {});
  }
  const navigated = pathOf(page.url()) !== startPath;
  const before = await shownState(page);
  let after = before;
  if (!navigated) {
    await page.goto(new URL(flow.start, page.url()).href); rec.add('navigate', startPath);
    await idle(page);
    after = await shownState(page);
  }
  return { spinner, elapsedMs, navigated, before, after, steps: rec.steps, selector };
}

async function slowNetwork(ctx: ProbeContext, flow: Flow): Promise<RawFinding[]> {
  const out: RawFinding[] = [];
  const page = ctx.page;
  await open(ctx, page, flow.start, new Recorder(() => page));
  const count = (await submits(ctx, page)).length;
  for (let i = 0; i < count; i++) {
    // The same save on a normal network is the baseline: only differences the slow network
    // introduces are flagged.
    const base = await saveOnce(ctx, flow, i, false);
    const slow = await saveOnce(ctx, flow, i, true);
    if (!base || !slow) continue;
    const data = { throttle: SLOW_3G, apiDelayMs: 3000, slow, baseline: base };
    if (slow.spinner && !base.spinner) {
      out.push(await finding(ctx, page, { kind: 'slow_network', selector: slow.selector, steps: slow.steps, data,
        title: 'A loading indicator is still showing 30 s after saving on a slow network',
        observed: `After ${Math.round(slow.elapsedMs / 1000)} s on Slow 3G with API responses delayed 3 s, the page still shows a loading state`,
        expected: 'the save finishes or fails with a message' }));
      continue;
    }
    const stale = !slow.navigated && slow.before !== slow.after;
    const staleOnFastNetwork = !base.navigated && base.before !== base.after;
    if (stale && !staleOnFastNetwork) {
      out.push(await finding(ctx, page, { kind: 'slow_network', selector: slow.selector, steps: slow.steps, data,
        title: 'After saving on a slow network the page shows a stale value',
        observed: `On Slow 3G with API responses delayed 3 s, the page after saving showed: "${slow.before.slice(0, 300)}"; loading it again shows: "${slow.after.slice(0, 300)}"`,
        expected: 'the page shows the saved value once the save completes' }));
    }
  }
  return out;
}

async function backRefresh(ctx: ProbeContext, flow: Flow): Promise<RawFinding[]> {
  const out: RawFinding[] = [];
  const page = ctx.page;
  const onDialog = (d: import('playwright').Dialog) => { void d.accept().catch(() => {}); };
  page.on('dialog', onDialog);
  try {
    await open(ctx, page, flow.start, new Recorder(() => page));
    const count = (await submits(ctx, page)).length;
    for (let i = 0; i < count; i++) {
      const rec = new Recorder(() => page);
      await open(ctx, page, flow.start, rec);
      const b = (await submits(ctx, page))[i];
      if (!b) continue;
      const sel = await b.evaluate(stableFn);
      await changeForm(page, b, ctx.account, rec, 'back');
      await b.click({ timeout: 10_000 }).catch(() => {});
      rec.add('submit', sel);
      await idle(page, 8000);
      const landed = page.url();
      const confirmation = await shownState(page);
      for (const nav of ['reload', 'back'] as const) {
        const w = watchNonGet(page);
        if (nav === 'reload') await page.reload().catch(() => {}); else await page.goBack().catch(() => {});
        rec.add(nav);
        await idle(page, 8000);
        w.stop();
        const shownNow = nav === 'reload' ? await shownState(page) : null;
        const resubmitted = w.list.length > 0;
        const changed = nav === 'reload' && pathOf(landed) !== pathOf(new URL(flow.start, landed).href) && shownNow !== confirmation;
        if (resubmitted || changed) {
          out.push(await finding(ctx, page, { kind: 'back_refresh', selector: sel, steps: rec.steps,
            title: resubmitted ? `${nav === 'reload' ? 'Reloading' : 'Going back'} after submitting sends the form again` : 'Reloading the confirmation page shows a different state',
            observed: resubmitted
              ? `${nav}() after submit sent ${w.list.map((r) => `${r.method} ${pathOf(r.url)} -> ${r.status}`).join(', ')}`
              : `Confirmation before reload: "${confirmation.slice(0, 200)}"; after: "${(shownNow ?? '').slice(0, 200)}"`,
            expected: 'no request is repeated and the confirmation stays the same (redirect after POST)',
            data: { nav, requests: w.list, confirmation, after: shownNow } }));
          break;
        }
      }
    }
  } finally { page.off('dialog', onDialog); }
  return out;
}

async function twoTabs(ctx: ProbeContext, flow: Flow): Promise<RawFinding[]> {
  const out: RawFinding[] = [];
  const a = ctx.page;
  await open(ctx, a, flow.start, new Recorder(() => a));
  const count = (await submits(ctx, a)).length;
  for (let i = 0; i < count; i++) {
    const rec = new Recorder(() => a);
    await open(ctx, a, flow.start, rec);
    const ba = (await submits(ctx, a))[i];
    if (!ba) continue;
    const form = ba.locator('xpath=ancestor::form[1]');
    const fields = form.locator('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]), textarea, select');
    const values = await fields.evaluateAll((fs) => fs.map((f) => (f as HTMLInputElement).value));
    // An edit form: at least two fields that already hold saved values.
    const filled = values.map((v, k) => (v ? k : -1)).filter((k) => k >= 0);
    if (filled.length < 2) continue;
    const sel = await ba.evaluate(stableFn);
    const b = await ctx.context.newPage();
    try {
      await open(ctx, b, flow.start, rec);
      const bb = (await submits(ctx, b))[i]!;
      const [first, second] = [filled[0]!, filled[1]!];
      await changeForm(a, ba, ctx.account, rec, 'tab-1', first);
      const wantFirst = await fields.nth(first).inputValue();
      const wa = watchNonGet(a);
      await ba.click(); rec.add('submit', sel, 'tab 1'); await idle(a, 8000); wa.stop();
      await changeForm(b, bb, ctx.account, rec, 'tab-2', second);
      const wb = watchNonGet(b);
      let dialog = false;
      b.once('dialog', (d) => { dialog = true; void d.dismiss().catch(() => {}); });
      await bb.click(); rec.add('submit', sel, 'tab 2'); await idle(b, 8000); wb.stop();
      const conflict = wb.list.some((r) => r.status === 409 || r.status === 412);
      const warned = dialog || await b.locator('[role=alert], [role=alertdialog]').filter({ hasText: /\S/ }).count() > 0;
      const saved = [...wa.list, ...wb.list].filter((r) => r.status !== null && r.status >= 200 && r.status < 300).length >= 2;
      if (conflict || warned || !saved) continue;
      await a.reload(); rec.add('reload'); await idle(a);
      const nowFirst = await a.locator('form').locator('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]), textarea, select').nth(first).inputValue();
      if (nowFirst !== wantFirst) {
        out.push(await finding(ctx, a, { kind: 'two_tabs', selector: sel, steps: rec.steps,
          title: 'Saving the same form in a second tab silently overwrites the first tab',
          observed: `Tab 1 saved field ${first + 1} as "${wantFirst}", tab 2 then saved another field; after a reload field ${first + 1} shows "${nowFirst}", with no warning in tab 2`,
          expected: 'both changes kept, or a warning that the data changed', data: { tab1: wa.list, tab2: wb.list } }));
      }
    } finally { await b.close(); }
  }
  return out;
}

export async function runProbe(kind: ProbeKind, ctx: ProbeContext, flow: Flow): Promise<RawFinding[]> {
  switch (kind) {
    case 'double_submit': return doubleSubmit(ctx, flow);
    case 'slow_network': return slowNetwork(ctx, flow);
    case 'back_refresh': return backRefresh(ctx, flow);
    case 'two_tabs': return twoTabs(ctx, flow);
  }
}
