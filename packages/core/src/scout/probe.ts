// Stage 1 of the scout: the capability probe (technical design, "Onboarding scout"). Code only,
// apart from one tiny scout.tools run per harness that lists the tools the harness can see. Each
// check is recorded as an active `capability` fact (role null). Any failed check stops `basset init`
// with a fix-it message: nothing later runs on a broken setup.
import { lookup as dnsLookup } from 'node:dns/promises';
import { tmpdir } from 'node:os';
import { launchBrowser as realLaunchBrowser } from '@basset/browser';
import { probeMcpServer as realProbeMcpServer } from '@basset/mcp-server';
import { toolsForRole, type MessageSink, type Role } from '@basset/plugin-api';
import { DockerSandbox, egressFor } from '@basset/harness';
import type { ScoutToolsResult } from '@basset/prompts';
import { resolveHarness, runRole } from '../agent.ts';
import { codeHostFor as realCodeHostFor, repoName } from '../codehost.ts';
import { git as realGit } from '../git.ts';
import type { JobContext } from '../jobs/types.ts';
import { notifySinks as realNotifySinks, addressOf } from '../jobs/crawl-notify.ts';
import { Facts } from '../facts.ts';
import { createRedactor } from '../log.ts';
import { SMS_SINK } from '../sms-webhook.ts';

export interface ProbeCheck { name: string; ok: boolean; detail: string; fix?: string; value?: unknown }
export interface ProbeOptions {
  /** Run the scout.tools listing per harness (needs a signed-in harness). Default true. */
  toolList?: boolean;
  /** Skip the Docker egress check (the local runner). Default: check when the runner is docker. */
  sandbox?: boolean;
  /** Which checks to run (default all). */
  only?: ('harness' | 'mcp' | 'browser' | 'sinks' | 'sandbox' | 'repo')[];
  /** Replaces the probe's outside calls (tests). Each defaults to the real function. */
  deps?: Partial<ProbeDeps>;
}

/** Time limits per check, in ms. The harness listing uses harness.timeout_s.scout instead. */
export interface ProbeLimits { browser: number; sinkDelivery: number; sinkPoll: number; repo: number; sandbox: number }
export const PROBE_LIMITS: ProbeLimits = { browser: 30_000, sinkDelivery: 10_000, sinkPoll: 500, repo: 30_000, sandbox: 60_000 };

type ProbeBrowser = { newPage(): Promise<{ goto(url: string, o: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<{ status(): number } | null> }>; close(): Promise<void> };
type ProbeSandbox = { exec(o: { role: 'verify'; cmd: string; cwd: string; timeoutMs: number }): Promise<{ output: string }> };

/** The probe's seam to the outside world: browser, DNS, HTTP, git, MCP, code host, sinks, Docker. */
export interface ProbeDeps {
  launchBrowser: () => Promise<ProbeBrowser>;
  lookup: (host: string) => Promise<unknown>;
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean }>;
  git: typeof realGit;
  probeMcpServer: typeof realProbeMcpServer;
  codeHostFor: typeof realCodeHostFor;
  notifySinks: typeof realNotifySinks;
  sandbox: () => ProbeSandbox;
  limits: Partial<ProbeLimits>;
}

const realDeps: Omit<ProbeDeps, 'limits'> = {
  launchBrowser: () => realLaunchBrowser(),
  lookup: (h) => dnsLookup(h),
  fetch: (url, init) => fetch(url, init),
  git: realGit,
  probeMcpServer: realProbeMcpServer,
  codeHostFor: realCodeHostFor,
  notifySinks: realNotifySinks,
  sandbox: () => new DockerSandbox({ egress: () => egressFor('scout', { harness: 'none', mcpHost: null }) }),
};

export class ProbeTimeout extends Error {
  constructor(check: string, ms: number) { super(`${check} timed out after ${ms / 1000} s`); }
}

/** Resolves with fn's value, or rejects with ProbeTimeout after ms. The timer never keeps the process alive. */
export async function withTimeout<T>(check: string, ms: number, fn: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_r, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeout(check, ms)), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([fn(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ProbeResult { checks: ProbeCheck[]; failed: ProbeCheck[] }

/** Harnesses any role uses (scout included). */
export function harnessesInUse(ctx: JobContext): string[] {
  const c = ctx.config;
  const roles: Role[] = ['scout', 'explore', 'crawl_ui', 'crawl_notify', 'classify', ...(c.fix ? ['fix', 'revise'] as const : [])];
  return [...new Set(roles.map((r) => resolveHarness(c, r).harness))];
}

export async function runProbe(ctx: JobContext, o: ProbeOptions = {}): Promise<ProbeResult> {
  const checks: ProbeCheck[] = [];
  const want = (k: NonNullable<ProbeOptions['only']>[number]) => !o.only || o.only.includes(k);
  const add = (c: ProbeCheck) => checks.push(c);
  const d: Omit<ProbeDeps, 'limits'> = { ...realDeps, ...o.deps };
  const lim: ProbeLimits = { ...PROBE_LIMITS, ...o.deps?.limits };

  if (want('harness')) {
    const listMs = (ctx.config.harness.timeout_s.scout ?? 600) * 1000;
    for (const name of harnessesInUse(ctx)) {
      try {
        const a = ctx.harnesses.get(name);
        // health() and capabilities() shell out to the CLI; they get the same bound as the listing run.
        const [h, caps] = await withTimeout(`harness ${name}`, listMs, async () => [await a.health(), await a.capabilities()] as const);
        const v: Record<string, unknown> = { version: h.version ?? null, auth: h.ok, schema_flag: caps.schemaFlag, mcp: caps.mcp };
        if (!h.ok) {
          add({ name: `harness ${name}`, ok: false, detail: h.detail ?? 'not healthy', value: v,
            fix: `install the ${name} CLI and sign in with its own login (see docs/harness.md)` });
          continue;
        }
        if (o.toolList !== false) {
          const expected = toolsForRole('scout');
          // The adapter enforces timeoutMs; the abort signal and the outer bound back it up for one that does not.
          const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(listMs)]);
          const res = await withTimeout(`harness ${name} tools`, listMs + 5_000, () => runRole(ctx, { role: 'scout', template: 'scout.tools',
            job: ctx.job, signal, harness: name, accountRole: null, timeoutMs: listMs,
            slots: { job_json: JSON.stringify({ job_id: ctx.job.id, harness: name, expected_tools: expected }) } }));
          const seen = (res.envelope?.result as ScoutToolsResult | null)?.tools ?? [];
          const norm = (t: string) => t.replace(/^mcp__[^_]+__/, '').replace(/^basset[._]/, '').replace(/_/g, '.');
          // Wire names turn every dot into an underscore, so compare those too (browser_wait_until).
          const wire = (t: string) => t.replace(/^mcp__[^_]+__/, '').replace(/^basset[._]/, '');
          const missing = expected.filter((t) => !seen.some((s) => norm(s) === t || s === t || wire(s) === t.replace(/\./g, '_')));
          v.tools = seen;
          v.missing_tools = missing;
          if (res.outcome !== 'done' || missing.length) {
            add({ name: `harness ${name} tools`, ok: false, value: v,
              detail: res.outcome === 'timeout' ? `the tool-listing run ended timeout (harness ${name} tools timed out after ${listMs / 1000} s)`
                : res.outcome !== 'done' ? `the tool-listing run ended ${res.outcome}` : `cannot see ${missing.join(', ')}`,
              fix: `check the ${name} adapter's MCP config and that Basset's MCP server is reachable from its sandbox` });
            continue;
          }
        }
        add({ name: `harness ${name}`, ok: true, detail: `${h.version ?? 'unknown version'}, signed in, schema ${caps.schemaFlag}`, value: v });
      } catch (e) {
        add({ name: e instanceof ProbeTimeout && /tools timed out/.test(e.message) ? `harness ${name} tools` : `harness ${name}`, ok: false, detail: (e as Error).message,
          fix: e instanceof ProbeTimeout ? `check that the ${name} CLI is installed, signed in and answers (see docs/harness.md)` : `check harness.default / harness.roles: ${name}` });
      }
    }
  }

  if (want('mcp') && ctx.mcp) {
    const runId = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'scout.probe' });
    try {
      const cfg = await ctx.mcp.attach({ runId, jobId: ctx.job.id, role: 'scout' });
      // Probe through the host's own address; the sandboxed path is covered by the tool listing.
      const url = cfg.url!.replace(/\/\/[^/]+\//, `//127.0.0.1:${new URL(cfg.url!).port}/`);
      const p = await withTimeout('mcp', lim.browser, () => d.probeMcpServer(url, cfg.headers ?? {}));
      const expected = toolsForRole('scout');
      const ok = expected.every((t) => p.responds.includes(t)) && p.responds.every((t) => expected.includes(t));
      add({ name: 'mcp', ok, detail: ok ? `scout token: ${p.responds.length} tools respond, ${p.forbidden.length} forbidden` : `scout token responds to ${p.responds.join(', ')}`,
        value: { responds: p.responds, forbidden: p.forbidden }, fix: ok ? undefined : 'the MCP server does not enforce role tokens as expected' });
    } catch (e) {
      add({ name: 'mcp', ok: false, detail: (e as Error).message, fix: 'Basset\'s MCP server did not start or is not reachable' });
    } finally {
      ctx.mcp.detach(runId);
      ctx.db.repos.runs.finish(runId, { outcome: 'done' });
    }
  }

  if (want('browser')) {
    const t = ctx.config.target;
    try {
      // One bound for launch, page load and lookups; a browser that launches late is still closed.
      const launching = d.launchBrowser();
      const browser = await withTimeout('browser', lim.browser, () => launching).catch((e: unknown) => {
        launching.then((br) => br.close()).catch(() => {});
        throw e;
      });
      try {
        const { status, thirdParty } = await withTimeout('browser', lim.browser, async () => {
          const page = await browser.newPage();
          const res = await page.goto(t.base_url, { waitUntil: 'domcontentloaded', timeout: lim.browser });
          const unresolved: string[] = [];
          for (const h of t.third_party_hosts) {
            try { await d.lookup(h.replace(/:\d+$/, '')); } catch { unresolved.push(h); }
          }
          return { status: res?.status() ?? 0, thirdParty: unresolved };
        });
        const ok = status > 0 && status < 500 && !thirdParty.length;
        add({ name: 'browser', ok, value: { status, unresolved: thirdParty },
          detail: ok ? `Chromium loads ${t.base_url} (${status})` : thirdParty.length ? `cannot resolve ${thirdParty.join(', ')}` : `${t.base_url} answered ${status}`,
          fix: ok ? undefined : 'start the target app (bun run demo for the demo app) or fix target.base_url / third_party_hosts' });
      } finally {
        await browser.close();
      }
    } catch (e) {
      add({ name: 'browser', ok: false, detail: (e as Error).message,
        fix: e instanceof ProbeTimeout ? 'start the target app (bun run demo for the demo app) or fix target.base_url; check that Chromium starts (bunx playwright install chromium)'
          : 'install Chromium (bunx playwright install chromium) and start the target app' });
    }
  }

  if (want('sinks') && ctx.config.notifications.enabled) {
    try {
      const sinks = await d.notifySinks(ctx);
      const n = ctx.config.notifications;
      for (const [ch, sink, id] of [['email', sinks.email, sinks.emailId], ['sms', sinks.sms, sinks.smsId]] as const) {
        if (!sink || !id) continue;
        const accounts = ctx.config.target.accounts.filter((a) => (ch === 'email' ? a.email : a.phone));
        // Recorded by account id, never by address: an address can equal a username loaded from the environment.
        const results: { account: string; arrived: boolean; ms: number | null }[] = [];
        for (const a of accounts) {
          const r = await testDelivery(ctx, ch, id, sink, addressOf(a, ch), n.sink_options[id] ?? {}, d.fetch, lim);
          results.push({ account: a.id, arrived: r.arrived, ms: r.ms });
        }
        const untested = results.some((r) => r.ms === null && !r.arrived);
        const failed = results.filter((r) => !r.arrived && r.ms !== null);
        add({ name: `sink ${ch} ${id}`, ok: !failed.length, value: { delivery: untested ? 'untested' : 'tested', results },
          detail: failed.length ? `no test message reached the sink address of ${failed.map((r) => r.account).join(', ')} within ${lim.sinkDelivery / 1000} s`
            : untested ? 'reachable; delivery untested (this sink has no send path)' : `test messages arrived (${results.map((r) => `${r.account} ${r.ms} ms`).join(', ')})`,
          fix: failed.length ? `check that ${id} is running and receives mail for the sink addresses` : undefined });
      }
    } catch (e) {
      add({ name: 'sinks', ok: false, detail: (e as Error).message, fix: 'start Mailpit and check notifications.sink_options' });
    }
  }

  if (want('sandbox') && o.sandbox) {
    try {
      const sb = d.sandbox();
      const r = await withTimeout('sandbox', lim.sandbox, () => sb.exec({ role: 'verify',
        cmd: 'curl -s -o /dev/null -m 5 -w "%{http_code}" https://example.com || echo blocked', cwd: '/tmp', timeoutMs: lim.sandbox }));
      const blocked = !/^(2|3)\d\d/.test(r.output.trim());
      add({ name: 'sandbox', ok: blocked, value: { output: r.output.trim().slice(0, 200) },
        detail: blocked ? 'Docker runs role containers; the egress proxy blocks a non-allowed host' : 'a role container reached a non-allowed host',
        fix: blocked ? undefined : 'build the sandbox images (docker/) and check the egress proxy' });
    } catch (e) {
      add({ name: 'sandbox', ok: false, detail: (e as Error).message, fix: 'install Docker and build the images in docker/ (or use --runner local)' });
    }
  }

  if (want('repo') && ctx.config.fix && ctx.config.code_host) {
    try {
      const fix = ctx.config.fix;
      const r = await withTimeout('repo', lim.repo, async () => {
        const host = await d.codeHostFor(ctx);
        const remote = await host.gitRemote(repoName(ctx.config));
        return d.git(tmpdir(), ['ls-remote', '--heads', remote.url, fix.repo.default_branch], { remote });
      });
      const ok = r.code === 0 && r.out.trim().length > 0;
      add({ name: 'repo', ok, value: { default_branch: ctx.config.fix.repo.default_branch },
        detail: ok ? `clone works; ${ctx.config.fix.repo.default_branch} exists` : `no branch ${ctx.config.fix.repo.default_branch}`,
        fix: ok ? undefined : 'check fix.repo.default_branch (the remote has no such branch)' });
    } catch (e) {
      add({ name: 'repo', ok: false, detail: (e as Error).message, fix: 'check code_host options (token or GitHub App) and fix.repo.url' });
    }
  }

  // Error messages can echo a remote URL or CLI output: mask every loaded secret before anything
  // is printed or stored (the facts table refuses a write that still holds one).
  const redact = createRedactor(ctx.secrets ?? []);
  for (const c of checks) {
    c.detail = redact(c.detail);
    if (c.fix) c.fix = redact(c.fix);
    if (c.value !== undefined) c.value = JSON.parse(redact(JSON.stringify(c.value)));
  }
  // Code produced these, so they are verified as written and go active at once.
  const facts = new Facts(ctx.db, ctx.secrets ?? []);
  for (const c of checks) {
    const f = facts.propose({ kind: 'capability', accountRole: null, key: c.name.replace(/\s+/g, ':'),
      value: { ok: c.ok, detail: c.detail, ...(c.value ? { value: c.value } : {}) }, note: c.detail });
    facts.recordVerification(f.id, c.ok, 'capability probe (code)');
    facts.activate(f.id, ctx.actor);
  }
  return { checks, failed: checks.filter((c) => !c.ok) };
}

/** Sends a test message to a sink address where Basset has a send path, and waits up to lim.sinkDelivery (10 s). */
async function testDelivery(ctx: JobContext, ch: 'email' | 'sms', id: string, sink: MessageSink, to: string,
  options: Record<string, unknown>, doFetch: ProbeDeps['fetch'], lim: ProbeLimits): Promise<{ to: string; arrived: boolean; ms: number | null }> {
  const since = new Date(Date.now() - 1000);
  const marker = `basset-probe-${ctx.job.id}-${Math.random().toString(36).slice(2, 8)}`;
  const t0 = Date.now();
  if (ch === 'sms' && id === SMS_SINK) {
    const w = ctx.config.notifications.sms_webhook;
    const r = await doFetch(`http://${w.host}:${w.port}/sms`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to, from: 'basset-probe', body: marker }), signal: AbortSignal.timeout(lim.sinkDelivery) }).catch(() => null);
    if (!r?.ok) return { to, arrived: false, ms: Date.now() - t0 };
  } else if (ch === 'email' && id === 'sink-mailpit') {
    // Mailpit's send API (POST /api/v1/send), confirmed against v1.33.1.
    const base = String(options.url ?? 'http://localhost:8025').replace(/\/$/, '');
    const r = await doFetch(`${base}/api/v1/send`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ From: { Email: 'probe@basset.invalid' }, To: [{ Email: to }], Subject: marker, Text: marker }),
      signal: AbortSignal.timeout(lim.sinkDelivery) }).catch(() => null);
    if (!r?.ok) return { to, arrived: false, ms: Date.now() - t0 };
  } else {
    return { to, arrived: false, ms: null };
  }
  while (Date.now() - t0 < lim.sinkDelivery) {
    const list = await sink.list({ to, since, channel: ch }).catch(() => []);
    for (const m of list) {
      const full = await sink.get(m.id).catch(() => null);
      if (full && (full.raw.includes(marker) || full.subject === marker)) return { to, arrived: true, ms: Date.now() - t0 };
    }
    await new Promise((r) => setTimeout(r, lim.sinkPoll));
  }
  return { to, arrived: false, ms: Date.now() - t0 };
}
