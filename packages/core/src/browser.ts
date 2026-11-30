// The core owns the browser (agents never drive Playwright): one fresh context per job, logged in
// through the TargetAuth plugin (or from a saved session with target.session.reuse on), evidence
// written through the evidence plugin and the `evidence` table, the allowlist/denylist enforced by
// @basset/browser's Guard, and every refusal audited.
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BrowserSession, Guard, GuardRefusal, launchBrowser, newJobContext, SignalHub,
  type ContextOptions, type EvidenceWriter, type JobContext, type RawFinding, type SessionEnvironment,
} from '@basset/browser';
import { ToolRefusal } from '@basset/mcp-server';
import type { EvidenceStore, TargetAuth, TestAccount } from '@basset/plugin-api';
import type { Browser } from 'playwright';
import type { BassetConfig } from './config/schema.ts';
import { fingerprint } from './fingerprint.ts';
import type { CoreContext } from './jobs/types.ts';
import type { RunHandlers } from './mcp.ts';
import { PluginRegistry } from './plugins.ts';
import { templatePath } from './routes.ts';
import { Facts, parseFactValue } from './facts.ts';
import { AUTH_RECIPE, authRef } from './scout/recipe.ts';
import { PlaceholderError, fillSelector, isPlaceholder, placeholdersIn, substitute, type NewAccountValues } from './scout/placeholders.ts';
import { createRedactor } from './log.ts';
import { notifySinks } from './jobs/crawl-notify.ts';
import { assertSessionDirSafe, clearSessions, loadSession, saveSession, sessionReuse, withLoginLock } from './auth/sessions.ts';
import { provisionedTestAccount } from './accounts/provision.ts';
import { waitUntil } from './accounts/steps.ts';
import { newAccountAsTestAccount } from './accounts/values.ts';

const registries = new WeakMap<BassetConfig, Promise<PluginRegistry>>();

/** The deployment's plugins, loaded once per config. */
export function pluginsFor(ctx: CoreContext): Promise<PluginRegistry> {
  let p = registries.get(ctx.config);
  if (!p) {
    p = new PluginRegistry(ctx.config, { db: ctx.db, log: ctx.log, baseDir: ctx.baseDir }).loadAll();
    registries.set(ctx.config, p);
  }
  return p;
}

/** Guard rules: config denylist plus active `denylist` rows. */
export function guardFor(ctx: CoreContext, actor: string): Guard {
  const t = ctx.config.target;
  const rows = ctx.db.repos.denylist.list({ status: 'active' });
  return new Guard({
    baseUrl: t.base_url,
    allowedHosts: t.allowed_hosts,
    deniedRoutes: [...t.denylist.routes, ...rows.filter((r) => r.kind === 'route').map((r) => r.pattern)],
    deniedSelectors: [...t.denylist.selectors, ...rows.filter((r) => r.kind === 'selector').map((r) => r.pattern)],
  }, (e) => {
    ctx.db.repos.audit.insert({ actor, action: 'browser.refused', subject: e.target, detail: e });
    ctx.log.warn(e, 'browser action refused');
  });
}

/** Evidence through the evidence plugin, recorded in the `evidence` table for one run. */
export function evidenceWriter(ctx: CoreContext, store: EvidenceStore, runId: string): EvidenceWriter {
  let seq = 0;
  return {
    async save(e) {
      const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
      seq += 1;
      const ref = await store.put(runId, `${String(seq).padStart(4, '0')}-${e.name}`, data, e.mime);
      return ctx.db.repos.evidence.insert({ runId, kind: e.kind, uri: ref.uri, mime: e.mime, caption: e.caption ?? null,
        sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length });
    },
  };
}

/**
 * A configured account (target.accounts), or with target.account_creation on, an account Basset
 * created (provisioned_accounts plus its 0600 secret file). Configured accounts win.
 */
export function accountFor(ctx: CoreContext, id?: string | null): TestAccount {
  const accts = ctx.config.target.accounts;
  const a = id ? accts.find((x) => x.id === id) : accts[0];
  if (a) return a;
  const p = id && ctx.config.target.account_creation.enabled ? provisionedTestAccount(ctx, id) : null;
  if (!p) throw new Error(`no test account '${id}' in target.accounts${ctx.config.target.account_creation.enabled ? ' or among the live accounts Basset created' : ''}`);
  return p;
}

export interface BrowserJob {
  browser: Browser;
  job: JobContext;
  guard: Guard;
  hub: SignalHub;
  session: BrowserSession;
  evidence: EvidenceWriter;
  account: TestAccount;
  /** The TargetAuth plugin that logged the context in (to check and restore the session). */
  auth: TargetAuth;
  /** MCP backends for this run's browser tools. */
  handlers(): RunHandlers;
  /** Closes the browser and stores trace, video and HAR as evidence. */
  close(): Promise<void>;
}

export interface BrowserJobOptions {
  runId: string;
  actor: string;
  accountId?: string | null;
  viewport?: { w: number; h: number };
  /** Off for probes and discovery to keep them fast. */
  record?: boolean;
  /** false: start logged out (the scout learns how to log in). Default: log in through TargetAuth. */
  login?: boolean;
  /**
   * The scout's browser: browser.type substitutes placeholders ({{account.password}}, ...) and the
   * step records the placeholder; snapshot DOM is redacted of every loaded secret.
   */
  scout?: boolean;
  /** Apply verified interruption and readiness facts (default true; off for the scout, which learns them). */
  environment?: boolean;
  /** The account to use, instead of looking accountId up (a created account being verified). */
  account?: TestAccount;
  /**
   * The account scout's browser (design addendum 49): browser.type fills {{new.*}} from these
   * values, browser.wait_until answers, and snapshots blank password-like cells first.
   * `onCreating` runs once, the first time a {{new.*}} value is typed (the account may now exist).
   */
  accountScout?: { role: string; values: NewAccountValues; onCreating?: () => void };
  /** Store no evidence at all (replays of creation and retire recipes: no model, nothing to cite). */
  noEvidence?: boolean;
  /** Retire replay only: the Guard keeps the allowlist and denied routes but not denied selectors (the step runner checks them). */
  allowDeniedSelectors?: boolean;
}

/** Blanks the text of table cells whose column header looks like a password, secret, token or PIN (buttons stay). */
async function maskSecretCells(page: JobContext['page']): Promise<void> {
  await page.evaluate(() => {
    const re = /pass(word)?|secret|token|pin/i;
    for (const table of Array.from(document.querySelectorAll('table'))) {
      const head = table.querySelector('thead tr') ?? table.querySelector('tr');
      if (!head) continue;
      const cols = Array.from(head.children).map((h, i) => (re.test(h.textContent ?? '') ? i : -1)).filter((i) => i >= 0);
      if (!cols.length) continue;
      for (const row of Array.from(table.querySelectorAll('tr'))) {
        if (row === head) continue;
        for (const c of cols) {
          const cell = row.children[c];
          if (!cell) continue;
          const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
          const nodes: Text[] = [];
          for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
          for (const t of nodes) if (!t.parentElement?.closest('button, a, [role=button]') && t.data.trim()) t.data = '[masked]';
        }
      }
    }
  }).catch(() => {});
}

/** Drops value="..." from password inputs in a DOM string. */
export function maskPasswordInputs(dom: string): string {
  return dom.replace(/<input\b[^>]*>/gi, (tag) => (/type\s*=\s*["']?password/i.test(tag) ? tag.replace(/\svalue\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '') : tag));
}

/** The TargetAuth plugin for this deployment (the configured one, else auth-recipe). */
export async function targetAuth(ctx: CoreContext): Promise<TargetAuth> {
  const plugins = await pluginsFor(ctx);
  const ref = authRef(ctx.config);
  return await plugins.create('auth', ref.plugin, ref.options) as TargetAuth;
}

/** Interruptions and readiness signals verified for an account role, for BrowserSession. */
export function sessionEnvironment(ctx: CoreContext, accountRole: string | null): SessionEnvironment {
  const facts = new Facts(ctx.db).active(accountRole, ['interruption', 'readiness']);
  const interruptions = facts.filter((f) => f.kind === 'interruption').map((f) => {
    const v = parseFactValue<{ name: string; dismiss_selector: string }>(f);
    return { name: v.name, selector: v.dismiss_selector };
  });
  const readiness = new Map(facts.filter((f) => f.kind === 'readiness').map((f) => {
    const v = parseFactValue<{ route: string; ready_selector: string | null; gone_selector: string | null }>(f);
    return [templatePath(v.route), { ready: v.ready_selector, gone: v.gone_selector }] as const;
  }));
  return { interruptions, readinessFor: (path) => readiness.get(templatePath(path)) };
}

/** The line a person waiting on their phone sees before a login that may send an MFA push. Never the username. */
export function announceLogin(ctx: CoreContext, account: TestAccount, actor: string): void {
  const secs = ctx.config.target.session.login_timeout_s;
  process.stderr.write(`logging in as ${account.id}; approve the sign-in prompt within ${secs} s\n`);
  ctx.db.repos.audit.insert({ actor, action: 'auth.login_started', subject: account.id, detail: { account: account.id, timeout_s: secs } });
}

/**
 * A logged-in context for the account. Reuse off: a fresh login through TargetAuth, as always.
 * Reuse on (target.session.reuse): the saved session when it still passes auth.isLoggedIn, else one
 * login under the account's lock (so parallel jobs send one MFA push), saved for the next job.
 */
export async function loggedInContext(ctx: CoreContext, browser: Browser, opts: ContextOptions, account: TestAccount, auth: TargetAuth, actor: string): Promise<JobContext> {
  if (!sessionReuse(ctx.config)) return newJobContext(browser, { ...opts, auth });
  assertSessionDirSafe(ctx.config, ctx.baseDir ?? process.cwd());
  const reuse = async (): Promise<JobContext | null> => {
    const state = loadSession(ctx, account.id);
    if (!state) return null;
    const job = await newJobContext(browser, { ...opts, storageState: state });
    try {
      await job.page.goto(opts.baseUrl, { waitUntil: 'domcontentloaded' });
      await job.page.waitForLoadState('load', { timeout: 5000 }).catch(() => {});
      if (await auth.isLoggedIn(job.page as never).catch(() => false)) {
        await job.page.goto('about:blank');
        return job;
      }
    } catch (e) {
      ctx.log.warn({ account: account.id, err: (e as Error).message }, 'checking the saved session failed');
    }
    await job.close().catch(() => {});
    clearSessions(ctx, { accountId: account.id }, actor);
    return null;
  };
  const saved = await reuse();
  if (saved) return saved;
  return withLoginLock(ctx, account, async () => {
    const meanwhile = await reuse();          // another job may have logged in while this one waited
    if (meanwhile) return meanwhile;
    announceLogin(ctx, account, actor);
    // Saved before tracing starts (onLoggedIn), so the storage state never lands in the trace.
    return newJobContext(browser, { ...opts, auth, onLoggedIn: async (c) => { await saveSession(ctx, account.id, c, actor); } });
  });
}

export async function openBrowserJob(ctx: CoreContext, o: BrowserJobOptions): Promise<BrowserJob> {
  const plugins = await pluginsFor(ctx);
  const t = ctx.config.target;
  const store = await plugins.create('evidence', ctx.config.evidence.plugin, ctx.config.evidence.options);
  const auth = await targetAuth(ctx);
  let discarded = 0;
  const evidence: EvidenceWriter = o.noEvidence ? { save: async () => `discarded-${++discarded}` } : evidenceWriter(ctx, store, o.runId);
  const account = o.account ?? accountFor(ctx, o.accountId);
  const strict = guardFor(ctx, o.actor);
  const guard = o.allowDeniedSelectors ? new Guard({ ...strict.rules, deniedSelectors: [] }, (e) => {
    ctx.db.repos.audit.insert({ actor: o.actor, action: 'browser.refused', subject: e.target, detail: e });
  }) : strict;
  const browser = await launchBrowser();
  let job: JobContext;
  try {
    const opts: ContextOptions = {
      baseUrl: t.base_url, allowedHosts: t.allowed_hosts, thirdPartyHosts: t.third_party_hosts,
      viewport: o.viewport ?? ctx.config.crawl.viewports[0] ?? { w: 1280, h: 800 },
      account, recordDir: mkdtempSync(join(tmpdir(), 'basset-rec-')),
      video: o.record ?? true, trace: o.record ?? true,
      onBlocked: (url) => ctx.db.repos.audit.insert({ actor: o.actor, action: 'browser.blocked_request', subject: url }),
    };
    // The scout and login:false contexts start logged out and never load a saved session.
    job = o.login === false ? await newJobContext(browser, opts)
      : await loggedInContext(ctx, browser, opts, account, auth, o.actor);
  } catch (e) {
    await browser.close();
    // A login recipe that fails on replay is one of scout.refresh's triggers (guard reads this row).
    if (authRef(ctx.config).plugin === AUTH_RECIPE && o.login !== false) {
      ctx.db.repos.audit.insert({ actor: o.actor, action: 'auth.recipe_failed', subject: account.role, detail: { account: account.id, error: (e as Error).message } });
    }
    if (sessionReuse(ctx.config) && o.login !== false) clearSessions(ctx, { accountId: account.id }, o.actor);
    throw e;
  }
  const hub = new SignalHub({
    evidence,
    cfg: {
      baseUrl: t.base_url, allowedHosts: t.allowed_hosts, ignoreConsole: ctx.config.crawl.ignore.console,
      ignoreNetworkHosts: ctx.config.crawl.ignore.network_hosts, expectedStatus: t.expected_status,
      deniedRoutes: guard.rules.deniedRoutes,
      // A replay with no evidence hunts no bugs: skip the per-page checks (and their screenshots).
      pageChecks: !o.noEvidence,
    },
  });
  const session = new BrowserSession(job, guard, hub, evidence);
  if (o.environment !== false && !o.scout) session.setEnvironment(sessionEnvironment(ctx, account.role));
  const since = new Date();
  const sinks = o.scout ? await notifySinks(ctx).catch(() => null) : null;
  const redact = createRedactor(ctx.secrets ?? []);
  const as = o.accountScout;
  // {{sink.*}} reads the new account's address while the account scout creates one.
  const sinkAccount = as ? newAccountAsTestAccount(as.role, as.values) : account;
  let creating = false;
  // The scout types placeholders; the real value is filled here and never recorded or shown.
  const typeFor = async (selector: string, text: string) => {
    if (!o.scout || !placeholdersIn(text).length) return session.type(selector, text);
    try {
      const real = await substitute(text, { account: sinkAccount, newAccount: as?.values ?? null, sinks, since, allowedHosts: t.allowed_hosts });
      if (as && !creating && placeholdersIn(text).some((n) => n.startsWith('new.'))) { creating = true; as.onCreating?.(); }
      return await session.type(labelled(selector), real, { record: text });
    } catch (e) {
      if (e instanceof PlaceholderError) throw new ToolRefusal('placeholder', e.message);
      throw e;
    }
  };
  // The account scout may point at the new account's row by {{new.label}} (a non-secret tag).
  const labelled = (selector: string) => {
    if (!as || !placeholdersIn(selector).length) return selector;
    try { return fillSelector(selector, { label: as.values.label }); } catch (e) { throw new ToolRefusal('placeholder', (e as Error).message); }
  };
  const typeArgOk = (text: string) => !o.scout || !text.length || isPlaceholder(text) || !placeholdersIn(text).length;
  const refusals = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    try { return await fn(...a); } catch (e) {
      if (e instanceof GuardRefusal) throw new ToolRefusal(e.code, e.message);
      throw e;
    }
  };
  return {
    browser, job, guard, hub, session, evidence, account, auth,
    handlers: () => ({
      'browser.navigate': refusals((a) => session.navigate(String(a.path))),
      'browser.click': refusals((a) => session.click(labelled(String(a.selector)))),
      'browser.type': refusals(async (a) => {
        const text = String(a.text);
        if (!typeArgOk(text)) throw new ToolRefusal('placeholder', 'type a placeholder on its own, e.g. {{account.password}}');
        return typeFor(String(a.selector), text);
      }),
      'browser.select': refusals((a) => session.select(String(a.selector), a.values as string[])),
      'browser.press': refusals((a) => session.press(String(a.key))),
      'browser.snapshot': async () => {
        if (as) await maskSecretCells(job.page);
        const s = await session.snapshot();
        return o.scout ? { ...s, dom: redact(as ? maskPasswordInputs(s.dom) : s.dom) } : s;
      },
      'browser.signals': () => session.signals(),
      'evidence.capture': async (a) => {
        if (as) await maskSecretCells(job.page);
        return session.capture(String(a.label));
      },
      ...(as ? {
        // The account scout's long wait for an asynchronous generator: polled here, capped by code.
        'browser.wait_until': async (a: Record<string, unknown>) => {
          const cap = ctx.config.target.account_creation.populate_timeout_s;
          let selector: string;
          try { selector = fillSelector(String(a.selector), { label: as.values.label }); } catch (e) {
            throw new ToolRefusal('placeholder', (e as Error).message);
          }
          const timeoutS = Math.min(cap, a.timeout_s === undefined ? cap : Number(a.timeout_s));
          const every = a.reload_every_s === undefined ? null : Number(a.reload_every_s);
          const r = await waitUntil({
            visible: () => job.page.locator(selector).first().isVisible(),
            reload: async () => { await job.page.reload({ waitUntil: 'domcontentloaded' }); },
            timeoutMs: timeoutS * 1000, reloadEveryMs: every ? every * 1000 : null, now: () => Date.now(),
          });
          return { appeared: r.appeared, waited_s: Math.round(r.waitedMs / 1000), reloads: r.reloads, timeout_s: timeoutS };
        },
      } : {}),
    }),
    async close() {
      await hub.close();
      const files = await job.close();
      await browser.close();
      const put = async (path: string | undefined, kind: 'trace' | 'video' | 'network', mime: string, caption: string) => {
        if (!path) return;
        try { await evidence.save({ kind, name: path.split('/').at(-1)!, data: readFileSync(path), mime, caption }); } catch (e) {
          ctx.log.warn({ path, kind, err: (e as Error).message }, 'recording not stored');
        }
      };
      await put(files.trace, 'trace', 'application/zip', 'Playwright trace');
      await put(files.video, 'video', 'video/webm', 'video');
      await put(files.har, 'network', 'application/json', 'HAR (auth headers and cookies stripped)');
    },
  };
}

/**
 * `basset auth login`: drops the account's saved session, logs in now (headless, the same path a
 * job takes, with the approve-the-prompt line) and saves the new session. Needs target.session.reuse.
 */
export async function loginAndSave(ctx: CoreContext, accountId: string, actor: string): Promise<void> {
  const t = ctx.config.target;
  const auth = await targetAuth(ctx);
  const account = accountFor(ctx, accountId);
  clearSessions(ctx, { accountId: account.id }, actor);
  const browser = await launchBrowser();
  try {
    const job = await loggedInContext(ctx, browser, {
      baseUrl: t.base_url, allowedHosts: t.allowed_hosts, thirdPartyHosts: t.third_party_hosts,
      viewport: ctx.config.crawl.viewports[0] ?? { w: 1280, h: 800 }, account,
      recordDir: mkdtempSync(join(tmpdir(), 'basset-login-')), video: false, trace: false,
    }, account, auth, actor);
    await job.close();
  } catch (e) {
    if (authRef(ctx.config).plugin === AUTH_RECIPE) {
      ctx.db.repos.audit.insert({ actor, action: 'auth.recipe_failed', subject: account.role, detail: { account: account.id, error: (e as Error).message } });
    }
    throw e;
  } finally {
    await browser.close();
  }
}

/** Stores a signal or probe finding (surface ui) with its route and fingerprint. */
export function storeRawFinding(ctx: CoreContext, runId: string, f: RawFinding): string {
  const template = templatePath(f.path);
  const route = ctx.db.repos.routes.byTemplate(template) ?? ctx.db.repos.routes.upsert({ template, source: 'crawl' }).route;
  return ctx.db.repos.findings.insert({
    runId, routeId: route.id, surface: 'ui', source: f.source, kind: f.kind, title: f.title, expected: f.expected,
    observed: f.observed, reproSteps: f.steps, severity: f.severity, modelConfidence: null,
    fingerprint: fingerprint({ surface: 'ui', routeTemplate: template, kind: f.kind, signatureType: f.signatureType, signature: f.signature }),
    evidenceIds: f.evidenceIds,
  });
}

/**
 * Logs an account in through the TargetAuth plugin (or, with target.session.reuse on, reuses its
 * saved session) and writes a copy of the context's storage state (cookies, local storage) to a
 * fresh file, mode 0600, so a repro script can run logged in without ever seeing the password.
 * Never the canonical saved session: that file is not handed to a sandbox. Returns the copy's path.
 */
export async function writeStorageState(ctx: CoreContext, accountId?: string | null, path?: string): Promise<string> {
  const t = ctx.config.target;
  const auth = await targetAuth(ctx);
  const account = accountFor(ctx, accountId);
  const browser = await launchBrowser();
  try {
    const job = await loggedInContext(ctx, browser, {
      baseUrl: t.base_url, allowedHosts: t.allowed_hosts, thirdPartyHosts: t.third_party_hosts,
      viewport: ctx.config.crawl.viewports[0] ?? { w: 1280, h: 800 }, account,
      recordDir: mkdtempSync(join(tmpdir(), 'basset-state-')), video: false, trace: false,
    }, account, auth, 'core:repro');
    const out = path ?? join(mkdtempSync(join(tmpdir(), 'basset-state-')), 'storage-state.json');
    const fd = openSync(out, 'w', 0o600);
    try { writeSync(fd, JSON.stringify(await job.context.storageState())); } finally { closeSync(fd); }
    chmodSync(out, 0o600);
    await job.close();
    return out;
  } finally {
    await browser.close();
  }
}
