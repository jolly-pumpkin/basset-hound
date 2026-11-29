// Stage 1 of the scout: the capability probe (technical design, "Onboarding scout"). Code only,
// apart from one tiny scout.tools run per harness that lists the tools the harness can see. Each
// check is recorded as an active `capability` fact (role null). Any failed check stops `basset init`
// with a fix-it message: nothing later runs on a broken setup.
import { lookup } from 'node:dns/promises';
import { tmpdir } from 'node:os';
import { launchBrowser } from '@basset/browser';
import { probeMcpServer } from '@basset/mcp-server';
import { toolsForRole, type MessageSink, type Role } from '@basset/plugin-api';
import { DockerSandbox, egressFor } from '@basset/harness';
import type { ScoutToolsResult } from '@basset/prompts';
import { resolveHarness, runRole } from '../agent.ts';
import { codeHostFor, repoName } from '../codehost.ts';
import { git } from '../git.ts';
import type { JobContext } from '../jobs/types.ts';
import { notifySinks, addressOf } from '../jobs/crawl-notify.ts';
import { Facts } from '../facts.ts';
import { SMS_SINK } from '../sms-webhook.ts';


export interface ProbeCheck { name: string; ok: boolean; detail: string; fix?: string; value?: unknown }
export interface ProbeOptions {
  /** Run the scout.tools listing per harness (needs a signed-in harness). Default true. */
  toolList?: boolean;
  /** Skip the Docker egress check (the local runner). Default: check when the runner is docker. */
  sandbox?: boolean;
  /** Which checks to run (default all). */
  only?: ('harness' | 'mcp' | 'browser' | 'sinks' | 'sandbox' | 'repo')[];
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

  if (want('harness')) {
    for (const name of harnessesInUse(ctx)) {
      try {
        const a = ctx.harnesses.get(name);
        const h = await a.health();
        const caps = await a.capabilities();
        const v: Record<string, unknown> = { version: h.version ?? null, auth: h.ok, schema_flag: caps.schemaFlag, mcp: caps.mcp };
        if (!h.ok) {
          add({ name: `harness ${name}`, ok: false, detail: h.detail ?? 'not healthy', value: v,
            fix: `install the ${name} CLI and sign in with its own login (see docs/harness.md)` });
          continue;
        }
        if (o.toolList !== false) {
          const expected = toolsForRole('scout');
          const res = await runRole(ctx, { role: 'scout', template: 'scout.tools', job: ctx.job, signal: ctx.signal, harness: name, accountRole: null,
            slots: { job_json: JSON.stringify({ job_id: ctx.job.id, harness: name, expected_tools: expected }) } });
          const seen = (res.envelope?.result as ScoutToolsResult | null)?.tools ?? [];
          const norm = (t: string) => t.replace(/^mcp__[^_]+__/, '').replace(/^basset[._]/, '').replace(/_/g, '.');
          const missing = expected.filter((t) => !seen.some((s) => norm(s) === t || s === t));
          v.tools = seen;
          v.missing_tools = missing;
          if (res.outcome !== 'done' || missing.length) {
            add({ name: `harness ${name} tools`, ok: false, value: v,
              detail: res.outcome !== 'done' ? `the tool-listing run ended ${res.outcome}` : `cannot see ${missing.join(', ')}`,
              fix: `check the ${name} adapter's MCP config and that Basset's MCP server is reachable from its sandbox` });
            continue;
          }
        }
        add({ name: `harness ${name}`, ok: true, detail: `${h.version ?? 'unknown version'}, signed in, schema ${caps.schemaFlag}`, value: v });
      } catch (e) {
        add({ name: `harness ${name}`, ok: false, detail: (e as Error).message, fix: `check harness.default / harness.roles: ${name}` });
      }
    }
  }

  if (want('mcp') && ctx.mcp) {
    const runId = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'scout.probe' });
    try {
      const cfg = await ctx.mcp.attach({ runId, jobId: ctx.job.id, role: 'scout' });
      // Probe through the host's own address; the sandboxed path is covered by the tool listing.
      const url = cfg.url!.replace(/\/\/[^/]+\//, `//127.0.0.1:${new URL(cfg.url!).port}/`);
      const p = await probeMcpServer(url, cfg.headers ?? {});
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
      const browser = await launchBrowser();
      try {
        const page = await browser.newPage();
        const res = await page.goto(t.base_url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        const status = res?.status() ?? 0;
        const thirdParty: string[] = [];
        for (const h of t.third_party_hosts) {
          try { await lookup(h.replace(/:\d+$/, '')); } catch { thirdParty.push(h); }
        }
        const ok = status > 0 && status < 500 && !thirdParty.length;
        add({ name: 'browser', ok, value: { status, unresolved: thirdParty },
          detail: ok ? `Chromium loads ${t.base_url} (${status})` : thirdParty.length ? `cannot resolve ${thirdParty.join(', ')}` : `${t.base_url} answered ${status}`,
          fix: ok ? undefined : 'start the target app (bun run demo for the demo app) or fix target.base_url / third_party_hosts' });
      } finally {
        await browser.close();
      }
    } catch (e) {
      add({ name: 'browser', ok: false, detail: (e as Error).message, fix: 'install Chromium (bunx playwright install chromium) and start the target app' });
    }
  }

  if (want('sinks') && ctx.config.notifications.enabled) {
    try {
      const sinks = await notifySinks(ctx);
      const n = ctx.config.notifications;
      for (const [ch, sink, id] of [['email', sinks.email, sinks.emailId], ['sms', sinks.sms, sinks.smsId]] as const) {
        if (!sink || !id) continue;
        const accounts = ctx.config.target.accounts.filter((a) => (ch === 'email' ? a.email : a.phone));
        // Recorded by account id, never by address: an address can equal a username loaded from the environment.
        const results: { account: string; arrived: boolean; ms: number | null }[] = [];
        for (const a of accounts) {
          const r = await testDelivery(ctx, ch, id, sink, addressOf(a, ch), n.sink_options[id] ?? {});
          results.push({ account: a.id, arrived: r.arrived, ms: r.ms });
        }
        const untested = results.some((r) => r.ms === null && !r.arrived);
        const failed = results.filter((r) => !r.arrived && r.ms !== null);
        add({ name: `sink ${ch} ${id}`, ok: !failed.length, value: { delivery: untested ? 'untested' : 'tested', results },
          detail: failed.length ? `no test message reached the sink address of ${failed.map((r) => r.account).join(', ')} within 10 s`
            : untested ? 'reachable; delivery untested (this sink has no send path)' : `test messages arrived (${results.map((r) => `${r.account} ${r.ms} ms`).join(', ')})`,
          fix: failed.length ? `check that ${id} is running and receives mail for the sink addresses` : undefined });
      }
    } catch (e) {
      add({ name: 'sinks', ok: false, detail: (e as Error).message, fix: 'start Mailpit and check notifications.sink_options' });
    }
  }

  if (want('sandbox') && o.sandbox) {
    try {
      const sb = new DockerSandbox({ egress: () => egressFor('scout', { harness: 'none', mcpHost: null }) });
      const r = await sb.exec({ role: 'verify', cmd: 'curl -s -o /dev/null -m 5 -w "%{http_code}" https://example.com || echo blocked', cwd: '/tmp', timeoutMs: 60_000 });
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
      const host = await codeHostFor(ctx);
      const remote = await host.gitRemote(repoName(ctx.config));
      const r = await git(tmpdir(), ['ls-remote', '--heads', remote.url, ctx.config.fix.repo.default_branch], { remote });
      const ok = r.code === 0 && r.out.trim().length > 0;
      add({ name: 'repo', ok, value: { default_branch: ctx.config.fix.repo.default_branch },
        detail: ok ? `clone works; ${ctx.config.fix.repo.default_branch} exists` : `no branch ${ctx.config.fix.repo.default_branch}`,
        fix: ok ? undefined : 'check fix.repo.default_branch' });
    } catch (e) {
      add({ name: 'repo', ok: false, detail: (e as Error).message, fix: 'check code_host options (token or GitHub App) and fix.repo.url' });
    }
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

/** Sends a test message to a sink address where Basset has a send path, and waits up to 10 s. */
async function testDelivery(ctx: JobContext, ch: 'email' | 'sms', id: string, sink: MessageSink, to: string,
  options: Record<string, unknown>): Promise<{ to: string; arrived: boolean; ms: number | null }> {
  const since = new Date(Date.now() - 1000);
  const marker = `basset-probe-${ctx.job.id}-${Math.random().toString(36).slice(2, 8)}`;
  const t0 = Date.now();
  if (ch === 'sms' && id === SMS_SINK) {
    const w = ctx.config.notifications.sms_webhook;
    const r = await fetch(`http://${w.host}:${w.port}/sms`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to, from: 'basset-probe', body: marker }) }).catch(() => null);
    if (!r?.ok) return { to, arrived: false, ms: Date.now() - t0 };
  } else if (ch === 'email' && id === 'sink-mailpit') {
    // Mailpit's send API (POST /api/v1/send), confirmed against v1.33.1.
    const base = String(options.url ?? 'http://localhost:8025').replace(/\/$/, '');
    const r = await fetch(`${base}/api/v1/send`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ From: { Email: 'probe@basset.invalid' }, To: [{ Email: to }], Subject: marker, Text: marker }) }).catch(() => null);
    if (!r?.ok) return { to, arrived: false, ms: Date.now() - t0 };
  } else {
    return { to, arrived: false, ms: null };
  }
  while (Date.now() - t0 < 10_000) {
    const list = await sink.list({ to, since, channel: ch }).catch(() => []);
    for (const m of list) {
      const full = await sink.get(m.id).catch(() => null);
      if (full && (full.raw.includes(marker) || full.subject === marker)) return { to, arrived: true, ms: Date.now() - t0 };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { to, arrived: false, ms: Date.now() - t0 };
}
