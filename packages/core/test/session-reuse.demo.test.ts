// Session reuse against fixtures/demo-app's fake push MFA (runs when BASSET_DEMO_URL is set and the
// app runs with DEMO_TEST_ENDPOINTS=1; the CI `browser` job). The test plays the person approving
// the push on their phone, and counts pushes with the demo app's own counters.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  accountFor, createContext, loadSession, loggedInContext, openBrowserJob, parseConfig, sessionPath, syncRecipes, targetAuth, Facts,
  type CoreContext,
} from '../src/index.ts';
import { launchBrowser } from '@basset/browser';
import { silentLog } from './helpers.ts';

const DEMO = process.env.BASSET_DEMO_URL ?? '';
const api = (path: string, init?: RequestInit) => fetch(new URL(path, DEMO), init);
const stats = async () => (await (await api('/api/test/mfa')).json()) as { logins: number; approvalRequests: number; approvals: number; pending: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Captures what is written to stderr while fn runs (the approve-the-prompt line). */
async function stderrOf<T>(fn: () => Promise<T>): Promise<{ out: string; result?: T; error?: unknown }> {
  const orig = process.stderr.write.bind(process.stderr);
  let out = '';
  process.stderr.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stderr.write;
  try { const result = await fn(); return { out, result }; } catch (error) { return { out, error }; } finally {
    process.stderr.write = orig;
  }
}

/** A person approving the push `afterMs` after it is sent. Returns a stop function. */
function approveAfter(afterMs: number): () => void {
  let stopped = false;
  void (async () => {
    while (!stopped && (await stats()).pending === 0) await sleep(100);
    await sleep(afterMs);
    if (!stopped) await api('/api/mfa/approve', { method: 'POST' });
  })();
  return () => { stopped = true; };
}

const dirs: string[] = [];
const ctxs: CoreContext[] = [];

function demoCtx(session: Record<string, unknown>): CoreContext {
  const dir = mkdtempSync(join(tmpdir(), 'basset-reuse-'));
  dirs.push(dir);
  const config = parseConfig({
    version: 1, name: 'reuse', db: join(dir, 'basset.db'),
    target: {
      base_url: DEMO, allowed_hosts: [new URL(DEMO).host], session,
      accounts: [{ id: 'member', role: 'member', username: 'member@sink.test', password: '${P}', email: 'member@sink.test' }],
      denylist: { selectors: ['[data-danger]'], routes: ['/billing/cancel'] },
    },
  }, { P: 'demo-member' }).config;
  const ctx = createContext(config, { log: silentLog(), baseDir: dir, secrets: ['demo-member'] });
  ctxs.push(ctx);
  // The login recipe the scout would have verified (auth-recipe replays it; target.auth is null).
  const facts = new Facts(ctx.db, ['demo-member']);
  for (const [kind, key, value] of [
    ['login_recipe', 'login', { method: 'form', steps: [
      { action: 'goto', selector: null, value: '/login' },
      { action: 'type', selector: '#email', value: '{{account.username}}' },
      { action: 'type', selector: '#password', value: '{{account.password}}' },
      { action: 'click', selector: 'button[type="submit"]', value: null },
    ] }],
    ['logged_in_check', 'logged_in', { selector: 'a[href="/logout"]', session_note: null }],
  ] as const) {
    const f = facts.propose({ kind, accountRole: 'member', key, value, note: key });
    facts.recordVerification(f.id, true, 'test');
    facts.activate(f.id, 'job:test');
  }
  syncRecipes(ctx.db, ctx.config);
  return ctx;
}

function runId(ctx: CoreContext): string {
  const { job } = ctx.queue.enqueue({ kind: 'crawl.ui', dedupeKey: `t:${Math.random()}`, createdBy: 'test' });
  return ctx.db.repos.runs.start({ jobId: job.id, role: 'crawl_ui', mode: 'test' });
}

/** Opens a logged-in browser job, checks it is signed in at /, and closes it. */
async function job(ctx: CoreContext, o: { record?: boolean } = {}): Promise<string> {
  const run = runId(ctx);
  const bj = await openBrowserJob(ctx, { runId: run, actor: 'test', accountId: 'member', record: o.record ?? false });
  try {
    await bj.job.page.goto(new URL('/', DEMO).href);
    expect(await bj.job.page.locator('a[href="/logout"]').first().isVisible()).toBe(true);
  } finally { await bj.close(); }
  return run;
}

const audits = (ctx: CoreContext, action: string) => ctx.db.repos.audit.list({ limit: 500 }).filter((a) => a.action === action);

describe.skipIf(!DEMO)('session reuse with a fake MFA push (demo app)', () => {
  beforeAll(async () => { expect((await api('/api/test/mfa', { method: 'POST', body: JSON.stringify({ on: true }) })).ok).toBe(true); });
  afterEach(async () => { await api('/api/test/mfa', { method: 'POST', body: JSON.stringify({ on: true }) }); });
  afterAll(async () => {
    await api('/api/test/mfa', { method: 'POST', body: JSON.stringify({ on: false }) });
    for (const c of ctxs) c.db.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('logs in once (approved after ~3 s), then reuses the session with no push; a revoked session logs in again', async () => {
    const ctx = demoCtx({ reuse: true, login_timeout_s: 30 });
    let stop = approveAfter(3000);
    const first = await stderrOf(() => job(ctx));
    stop();
    expect(first.error).toBeUndefined();
    expect(first.out).toContain('logging in as member; approve the sign-in prompt within 30 s\n');
    expect(first.out).not.toContain('member@sink.test');
    expect(await stats()).toMatchObject({ logins: 1, approvalRequests: 1 });
    const path = loadSession(ctx, 'member')!;
    expect(path).toBe(sessionPath(ctx, 'member'));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(audits(ctx, 'auth.login_started')).toHaveLength(1);

    await job(ctx);                                   // the second job: zero logins, zero pushes
    expect(await stats()).toMatchObject({ logins: 1, approvalRequests: 1 });
    expect(audits(ctx, 'auth.login_started')).toHaveLength(1);

    const savedAt = statSync(path).mtimeMs;
    await api('/api/test/mfa', { method: 'DELETE' });  // the session ends server-side
    stop = approveAfter(500);
    try { await job(ctx); } finally { stop(); }
    expect(await stats()).toMatchObject({ logins: 2, approvalRequests: 2 });
    expect(audits(ctx, 'auth.session_cleared')).toHaveLength(1);
    expect(statSync(path).mtimeMs).toBeGreaterThan(savedAt);
  }, 90_000);

  it('a reused context\'s trace does not carry the saved storage state', async () => {
    const ctx = demoCtx({ reuse: true, login_timeout_s: 30 });
    const stop = approveAfter(200);
    try { await job(ctx); } finally { stop(); }
    const token = (JSON.parse(readFileSync(loadSession(ctx, 'member')!, 'utf8')) as { cookies: { name: string; value: string }[] })
      .cookies.find((c) => c.name === 'demo_session')!.value;
    // A reused context with tracing on (video off: it needs ffmpeg, which is not what is tested here).
    const browser = await launchBrowser();
    const recordDir = mkdtempSync(join(tmpdir(), 'basset-reuse-rec-'));
    dirs.push(recordDir);
    try {
      const t = ctx.config.target;
      const account = accountFor(ctx, 'member');
      const j = await loggedInContext(ctx, browser, { baseUrl: t.base_url, allowedHosts: t.allowed_hosts, thirdPartyHosts: [],
        viewport: { w: 1280, h: 800 }, account, recordDir, video: false, trace: true }, account, await targetAuth(ctx), 'test');
      await j.page.goto(new URL('/', DEMO).href);
      expect(await j.page.locator('a[href="/logout"]').first().isVisible()).toBe(true);
      const files = await j.close();
      expect(await stats()).toMatchObject({ approvalRequests: 1 });       // reused, not logged in again
      const events = execFileSync('unzip', ['-p', files.trace!, 'trace.trace'], { encoding: 'utf8', maxBuffer: 64 << 20 });
      // The trace's own events (context options, API calls) never hold the saved cookie; requests
      // carry it in trace.network exactly as they do after a fresh login today.
      expect(events.length).toBeGreaterThan(0);
      expect(events).not.toContain(token);
    } finally { await browser.close(); }
  }, 90_000);

  it('with reuse off, every job logs in, as before', async () => {
    const ctx = demoCtx({ reuse: false, login_timeout_s: 30 });
    for (let i = 1; i <= 2; i++) {
      const stop = approveAfter(200);
      try { await job(ctx); } finally { stop(); }
      expect((await stats()).approvalRequests).toBe(i);
    }
    expect(loadSession(ctx, 'member')).toBeNull();
    expect(audits(ctx, 'auth.login_started')).toHaveLength(0);
  }, 90_000);

  it('login_timeout_s is wired: 15 s is too short for a push approved at ~20 s', async () => {
    const ctx = demoCtx({ reuse: true, login_timeout_s: 15 });
    const stop = approveAfter(20_000);
    const t0 = Date.now();
    const r = await stderrOf(() => openBrowserJob(ctx, { runId: runId(ctx), actor: 'test', accountId: 'member', record: false }));
    stop();
    expect(String((r.error as Error | undefined)?.message)).toMatch(/did not reach the logged-in check/);
    expect(r.out).toContain('approve the sign-in prompt within 15 s');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(14_000);
    expect(audits(ctx, 'auth.recipe_failed')).toHaveLength(1);
    expect(loadSession(ctx, 'member')).toBeNull();
  }, 90_000);
});
