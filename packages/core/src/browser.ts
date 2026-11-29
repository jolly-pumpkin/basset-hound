// The core owns the browser (agents never drive Playwright): one fresh context per job, logged in
// through the TargetAuth plugin, evidence written through the evidence plugin and the `evidence`
// table, the allowlist/denylist enforced by @basset/browser's Guard, and every refusal audited.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BrowserSession, Guard, GuardRefusal, launchBrowser, newJobContext, SignalHub,
  type EvidenceWriter, type JobContext, type RawFinding, type SessionEnvironment,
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
import { PlaceholderError, isPlaceholder, placeholdersIn, substitute } from './scout/placeholders.ts';
import { createRedactor } from './log.ts';
import { notifySinks } from './jobs/crawl-notify.ts';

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

export function accountFor(ctx: CoreContext, id?: string | null): TestAccount {
  const accts = ctx.config.target.accounts;
  const a = id ? accts.find((x) => x.id === id) : accts[0];
  if (!a) throw new Error(`no test account '${id}' in target.accounts`);
  return a;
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

export async function openBrowserJob(ctx: CoreContext, o: BrowserJobOptions): Promise<BrowserJob> {
  const plugins = await pluginsFor(ctx);
  const t = ctx.config.target;
  const store = await plugins.create('evidence', ctx.config.evidence.plugin, ctx.config.evidence.options);
  const auth = await targetAuth(ctx);
  const evidence = evidenceWriter(ctx, store, o.runId);
  const account = accountFor(ctx, o.accountId);
  const guard = guardFor(ctx, o.actor);
  const browser = await launchBrowser();
  let job: JobContext;
  try {
    job = await newJobContext(browser, {
      baseUrl: t.base_url, allowedHosts: t.allowed_hosts, thirdPartyHosts: t.third_party_hosts,
      viewport: o.viewport ?? ctx.config.crawl.viewports[0] ?? { w: 1280, h: 800 },
      account, auth: o.login === false ? undefined : auth, recordDir: mkdtempSync(join(tmpdir(), 'basset-rec-')),
      video: o.record ?? true, trace: o.record ?? true,
      onBlocked: (url) => ctx.db.repos.audit.insert({ actor: o.actor, action: 'browser.blocked_request', subject: url }),
    });
  } catch (e) {
    await browser.close();
    // A login recipe that fails on replay is one of scout.refresh's triggers (guard reads this row).
    if (authRef(ctx.config).plugin === AUTH_RECIPE && o.login !== false) {
      ctx.db.repos.audit.insert({ actor: o.actor, action: 'auth.recipe_failed', subject: account.role, detail: { account: account.id, error: (e as Error).message } });
    }
    throw e;
  }
  const hub = new SignalHub({
    evidence,
    cfg: {
      baseUrl: t.base_url, allowedHosts: t.allowed_hosts, ignoreConsole: ctx.config.crawl.ignore.console,
      ignoreNetworkHosts: ctx.config.crawl.ignore.network_hosts, expectedStatus: t.expected_status,
      deniedRoutes: guard.rules.deniedRoutes,
    },
  });
  const session = new BrowserSession(job, guard, hub, evidence);
  if (o.environment !== false && !o.scout) session.setEnvironment(sessionEnvironment(ctx, account.role));
  const since = new Date();
  const sinks = o.scout ? await notifySinks(ctx).catch(() => null) : null;
  const redact = createRedactor(ctx.secrets ?? []);
  // The scout types placeholders; the real value is filled here and never recorded or shown.
  const typeFor = async (selector: string, text: string) => {
    if (!o.scout || !placeholdersIn(text).length) return session.type(selector, text);
    try {
      const real = await substitute(text, { account, sinks, since, allowedHosts: t.allowed_hosts });
      return await session.type(selector, real, { record: text });
    } catch (e) {
      if (e instanceof PlaceholderError) throw new ToolRefusal('placeholder', e.message);
      throw e;
    }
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
      'browser.click': refusals((a) => session.click(String(a.selector))),
      'browser.type': refusals(async (a) => {
        const text = String(a.text);
        if (!typeArgOk(text)) throw new ToolRefusal('placeholder', 'type a placeholder on its own, e.g. {{account.password}}');
        return typeFor(String(a.selector), text);
      }),
      'browser.select': refusals((a) => session.select(String(a.selector), a.values as string[])),
      'browser.press': refusals((a) => session.press(String(a.key))),
      'browser.snapshot': async () => {
        const s = await session.snapshot();
        return o.scout ? { ...s, dom: redact(s.dom) } : s;
      },
      'browser.signals': () => session.signals(),
      'evidence.capture': (a) => session.capture(String(a.label)),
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
 * Logs an account in through the TargetAuth plugin in a fresh context and writes the context's
 * storage state (cookies, local storage) to a file, so a repro script can run logged in without
 * ever seeing the password. Returns the file path.
 */
export async function writeStorageState(ctx: CoreContext, accountId?: string | null, path?: string): Promise<string> {
  const plugins = await pluginsFor(ctx);
  const t = ctx.config.target;
  const auth = await targetAuth(ctx);
  void plugins;
  const browser = await launchBrowser();
  try {
    const job = await newJobContext(browser, {
      baseUrl: t.base_url, allowedHosts: t.allowed_hosts, thirdPartyHosts: t.third_party_hosts,
      viewport: ctx.config.crawl.viewports[0] ?? { w: 1280, h: 800 }, account: accountFor(ctx, accountId), auth,
      recordDir: mkdtempSync(join(tmpdir(), 'basset-state-')), video: false, trace: false,
    });
    const out = path ?? join(mkdtempSync(join(tmpdir(), 'basset-state-')), 'storage-state.json');
    await job.context.storageState({ path: out });
    await job.close();
    return out;
  } finally {
    await browser.close();
  }
}
