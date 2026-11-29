// The browser behind Basset's MCP browser tools (technical design, "MCP tools"): every action is
// checked by the guard, recorded as a replayable step, followed by up to 5 s of network idle, and
// the hard-signal collectors run throughout. Every evidence ID handed to the agent is remembered,
// so the core can drop findings that cite anything else.
import type { Page } from 'playwright';
import type { JobContext } from './context.ts';
import { trimmedDom } from './dom.ts';
import type { Guard } from './guard.ts';
import type { SignalHub } from './signals/index.ts';
import type { EvidenceWriter, Step } from './types.ts';
import { networkQuiet, now, pathOf, trackNetwork } from './util.ts';

interface LogLine { at: number; kind: 'console' | 'network'; line: string }

/**
 * What the scout learned and code verified (technical design, "Where notes live"): the session
 * dismisses known interruptions and waits on a route's readiness signal after each navigation, so
 * crawlers don't mistake a banner or a slow load for a bug. Dismissals go through the Guard and are
 * not recorded as steps.
 */
export interface SessionEnvironment {
  interruptions: { name: string; selector: string }[];
  /** The readiness signal for a page path, if one is known. */
  readinessFor(path: string): { ready: string | null; gone: string | null } | undefined;
  /** How long to wait for a readiness signal (default 15 s). */
  readyTimeoutMs?: number;
}

export class BrowserSession {
  readonly steps: Step[] = [];
  /** Every evidence ID this session produced (snapshots, captures, signals). */
  readonly evidenceIds = new Set<string>();
  readonly #job: JobContext;
  readonly #guard: Guard;
  readonly #hub: SignalHub;
  readonly #evidence: EvidenceWriter;
  readonly #log: LogLine[] = [];
  #n = 0;
  #env: SessionEnvironment | null = null;

  constructor(job: JobContext, guard: Guard, hub: SignalHub, evidence: EvidenceWriter) {
    this.#job = job; this.#guard = guard; this.#hub = hub;
    this.#evidence = { save: async (e) => { const id = await evidence.save(e); this.evidenceIds.add(id); return id; } };
    const page = job.page;
    hub.bind({ steps: () => this.steps, evidence: this.#evidence });
    hub.attach(page);
    trackNetwork(page);
    page.on('console', (m) => this.#push('console', `${m.type()}: ${m.text()}`));
    page.on('pageerror', (e) => this.#push('console', `pageerror: ${e.message}`));
    page.on('response', (r) => this.#push('network', `${r.request().method()} ${r.url()} ${r.status()}`));
    page.on('requestfailed', (r) => this.#push('network', `${r.method()} ${r.url()} failed ${r.failure()?.errorText ?? ''}`));
  }

  get page(): Page { return this.#job.page; }

  setEnvironment(env: SessionEnvironment | null): void { this.#env = env; }

  /** Dismisses visible known interruptions and waits on the page's readiness signal. */
  async applyEnvironment(): Promise<{ dismissed: string[]; ready: boolean | null }> {
    const env = this.#env;
    if (!env) return { dismissed: [], ready: null };
    const dismissed: string[] = [];
    for (const i of env.interruptions) {
      try {
        const loc = this.page.locator(i.selector).first();
        if (!(await loc.isVisible({ timeout: 200 }).catch(() => false))) continue;
        const el = await this.#guard.checkElement(this.page, 'click', i.selector);
        await el.click({ timeout: 2000 });
        dismissed.push(i.name);
      } catch { /* refused or gone: leave it */ }
    }
    const r = env.readinessFor(pathOf(this.page.url()));
    let ready: boolean | null = null;
    if (r) {
      const timeout = env.readyTimeoutMs ?? 15_000;
      try {
        if (r.ready) await this.page.locator(r.ready).first().waitFor({ state: 'visible', timeout });
        if (r.gone) await this.page.locator(r.gone).first().waitFor({ state: 'hidden', timeout });
        ready = true;
      } catch { ready = false; }
    }
    return { dismissed, ready };
  }
  get evidence(): EvidenceWriter { return this.#evidence; }

  #push(kind: LogLine['kind'], line: string) {
    const t = Date.now();
    this.#log.push({ at: t, kind, line });
    while (this.#log.length && this.#log[0]!.at < t - 60_000) this.#log.shift();
  }

  #step(action: Step['action'], target?: string, value?: string) {
    this.steps.push({ n: ++this.#n, action, target, value, url: this.page.url(), at: now() });
  }

  async #settle(before: string) {
    await networkQuiet(this.page, 5000);
    try { this.#guard.checkLanded(this.page); } catch (e) {
      await this.page.goBack().catch(() => {});
      throw e;
    }
    if (this.page.url() !== before) {
      await this.applyEnvironment();
      await this.#hub.afterNavigation(this.page);
    } else await this.#hub.settle();
  }

  async navigate(path: string) {
    const url = this.#guard.checkNavigate(path);
    const res = await this.page.goto(url.href, { waitUntil: 'domcontentloaded' });
    this.#step('navigate', url.pathname);
    await this.#settle('');
    return { url: this.page.url(), status: res?.status() ?? null, title: await this.page.title() };
  }

  async click(selector: string, o: { twice?: boolean } = {}) {
    const loc = await this.#guard.checkElement(this.page, 'click', selector);
    const before = this.page.url();
    await loc.click({ timeout: 10_000 });
    if (o.twice) { await new Promise((r) => setTimeout(r, 50)); await loc.click({ timeout: 2000 }).catch(() => {}); }
    this.#step('click', selector, o.twice ? 'twice, 50 ms apart' : undefined);
    await this.#settle(before);
    return { url: this.page.url() };
  }

  /** Double click (step replay of double-submit findings; not an MCP tool). */
  async dblclick(selector: string) {
    const loc = await this.#guard.checkElement(this.page, 'click', selector);
    const before = this.page.url();
    await loc.dblclick({ timeout: 10_000 });
    this.#step('click', selector, 'dblclick');
    await this.#settle(before);
    return { url: this.page.url() };
  }

  /** `o.record` is what the step records instead of the typed text (a placeholder, never a secret). */
  async type(selector: string, text: string, o: { record?: string } = {}) {
    const loc = await this.#guard.checkElement(this.page, 'type', selector);
    await loc.fill(text, { timeout: 10_000 });
    this.#step('type', selector, o.record ?? text);
    await this.#settle(this.page.url());
    return { ok: true };
  }

  async select(selector: string, values: string[]) {
    const loc = await this.#guard.checkElement(this.page, 'select', selector);
    await loc.selectOption(values, { timeout: 10_000 });
    this.#step('select', selector, values.join(','));
    await this.#settle(this.page.url());
    return { ok: true };
  }

  async press(key: string) {
    const before = this.page.url();
    await this.page.keyboard.press(key);
    this.#step('press', undefined, key);
    await this.#settle(before);
    return { url: this.page.url() };
  }

  /** Screenshot + trimmed DOM (max 20 KB) + current URL; returns evidence IDs. */
  async snapshot() {
    const step = this.#n;
    const shot = await this.#evidence.save({ kind: 'screenshot', name: `shot_${step}.png`, mime: 'image/png',
      data: await this.page.screenshot(), caption: `step ${step} ${pathOf(this.page.url())}` });
    const dom = await trimmedDom(this.page);
    const domId = await this.#evidence.save({ kind: 'dom', name: `dom_${step}.txt`, mime: 'text/plain', data: dom, caption: `step ${step} DOM` });
    return { url: this.page.url(), step, dom, evidence_ids: [shot, domId] };
  }

  /** Hard signals collected since the last call, each with an evidence ID. */
  async signals() {
    await this.#hub.settle();
    return this.#hub.drain().map((s) => ({ kind: s.kind, title: s.title, observed: s.observed, path: s.path, evidence_ids: s.evidenceIds }));
  }

  /** Console and network lines from the last `ms` milliseconds (replay summaries). */
  recentLog(ms = 30_000): { console: string[]; network: string[] } {
    const cutoff = Date.now() - ms;
    const recent = this.#log.filter((l) => l.at >= cutoff);
    return { console: recent.filter((l) => l.kind === 'console').map((l) => l.line),
      network: recent.filter((l) => l.kind === 'network').map((l) => l.line) };
  }

  /** Screenshot, last 30 s of console and network, DOM; returns evidence IDs. */
  async capture(label: string) {
    const cutoff = Date.now() - 30_000;
    const recent = this.#log.filter((l) => l.at >= cutoff);
    const ids = [
      await this.#evidence.save({ kind: 'screenshot', name: 'capture.png', mime: 'image/png', data: await this.page.screenshot({ fullPage: true }), caption: label }),
      await this.#evidence.save({ kind: 'console', name: 'capture-console.txt', mime: 'text/plain',
        data: recent.filter((l) => l.kind === 'console').map((l) => l.line).join('\n'), caption: `${label}: console, last 30 s` }),
      await this.#evidence.save({ kind: 'network', name: 'capture-network.txt', mime: 'text/plain',
        data: recent.filter((l) => l.kind === 'network').map((l) => l.line).join('\n'), caption: `${label}: network, last 30 s` }),
      await this.#evidence.save({ kind: 'dom', name: 'capture-dom.txt', mime: 'text/plain', data: await trimmedDom(this.page), caption: `${label}: DOM` }),
    ];
    return { evidence_ids: ids, step: this.#n, url: this.page.url() };
  }
}
