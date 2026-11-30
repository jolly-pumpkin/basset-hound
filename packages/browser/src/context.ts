// Browser setup (technical design, "Browser setup", browser/context.ts): Chromium, one fresh
// BrowserContext per job and per replay; context.route('**/*') aborts any request whose host is
// not in allowed_hosts or third_party_hosts; video and Playwright trace on; HAR recorded with auth
// headers and cookies stripped before storage; viewport from crawl.viewports; locale and time
// zone from the account; login through the TargetAuth plugin before the first step.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { TargetAuth, TestAccount } from '@basset/plugin-api';
import { hostAllowed } from './util.ts';

export interface LaunchOptions { executablePath?: string; headless?: boolean }

/** PLAYWRIGHT_CHROMIUM_PATH selects a preinstalled Chromium (same convention as the demo app). */
export async function launchBrowser(o: LaunchOptions = {}): Promise<Browser> {
  const executablePath = o.executablePath ?? (process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined);
  return chromium.launch({ headless: o.headless ?? true, executablePath });
}

export interface ContextOptions {
  baseUrl: string;
  allowedHosts: readonly string[];
  thirdPartyHosts: readonly string[];
  viewport: { w: number; h: number };
  account?: TestAccount & { timezone?: string };
  auth?: TargetAuth;
  /**
   * A saved Playwright storage state file to start from (the core decides when; see
   * core/auth/sessions.ts). Applied with setStorageState before tracing starts, never as a
   * newContext option: the trace records newContext's options, cookies and all.
   */
  storageState?: string;
  /**
   * Runs right after auth.login. When set, the login and this callback run before tracing starts,
   * so a saved storage state (which the callback may read) never lands in the trace.
   */
  onLoggedIn?: (context: BrowserContext) => Promise<void>;
  /** Where video, trace and HAR are written before the core stores them as evidence. */
  recordDir: string;
  video?: boolean;
  trace?: boolean;
  /** Called for every request the allowlist blocks. */
  onBlocked?: (url: string) => void;
}

export interface JobContext {
  context: BrowserContext;
  page: Page;
  blocked: string[];
  /** Stops recording; returns the files written (trace.zip, video.webm, network.har). */
  close(): Promise<{ trace?: string; video?: string; har?: string }>;
}

const SECRET_HEADERS = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i;

/** Strips auth headers and cookies from a HAR file in place. */
export function stripHar(path: string): void {
  if (!existsSync(path)) return;
  const har = JSON.parse(readFileSync(path, 'utf8')) as { log?: { entries?: { request: Record<string, unknown>; response: Record<string, unknown> }[] } };
  for (const e of har.log?.entries ?? []) {
    for (const part of [e.request, e.response]) {
      if (Array.isArray(part.headers)) part.headers = (part.headers as { name: string }[]).filter((h) => !SECRET_HEADERS.test(h.name));
      if (Array.isArray(part.cookies)) part.cookies = [];
    }
  }
  writeFileSync(path, JSON.stringify(har));
}

export async function newJobContext(browser: Browser, o: ContextOptions): Promise<JobContext> {
  mkdirSync(o.recordDir, { recursive: true });
  const harPath = join(o.recordDir, 'network.har');
  const context = await browser.newContext({
    baseURL: o.baseUrl,
    viewport: { width: o.viewport.w, height: o.viewport.h },
    locale: o.account?.locale ?? 'en-US',
    timezoneId: o.account?.timezone ?? 'UTC',
    recordVideo: o.video === false ? undefined : { dir: join(o.recordDir, 'video'), size: { width: o.viewport.w, height: o.viewport.h } },
    recordHar: { path: harPath, content: 'omit' },
  });
  const blocked: string[] = [];
  const allowed = [...o.allowedHosts, ...o.thirdPartyHosts];
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    let host = '';
    try { host = new URL(url).host; } catch { /* data: and blob: have no host */ }
    if (!host || hostAllowed(host, allowed)) return route.continue();
    blocked.push(url);
    o.onBlocked?.(url);
    return route.abort('blockedbyclient');
  });
  if (o.storageState) await context.setStorageState(o.storageState);
  const login = async () => {
    if (!o.account || !o.auth) return;
    await o.auth.login(context as never, o.account);
    await o.onLoggedIn?.(context);
  };
  if (o.onLoggedIn) await login();
  if (o.trace !== false) await context.tracing.start({ screenshots: true, snapshots: true });
  if (!o.onLoggedIn) await login();
  const page = await context.newPage();
  return {
    context, page, blocked,
    async close() {
      const out: { trace?: string; video?: string; har?: string } = {};
      if (o.trace !== false) {
        out.trace = join(o.recordDir, 'trace.zip');
        await context.tracing.stop({ path: out.trace }).catch(() => { out.trace = undefined; });
      }
      const video = page.video();
      await context.close();
      if (video) out.video = await video.path().catch(() => undefined);
      stripHar(harPath);
      if (existsSync(harPath)) out.har = harPath;
      return out;
    },
  };
}
