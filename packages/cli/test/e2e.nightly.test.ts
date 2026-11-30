// The nightly end-to-end run (technical design, "Testing strategy": "basset init then a full day
// compressed (crawl, classify, triage via CLI, fix, verify, revise) on the demo app; assert final
// board state and metrics"). Model roles are stand-ins on CI runners (design addendum 46), driving
// Basset's real MCP tools: a scout that signs in with placeholders, a generic crawler, a judge that
// says present, dedupe that promotes, and a fixer whose first attempt deletes a test (verify fails,
// one revise round restores it). Everything else is real: the CLI, the jobs, the board, the demo
// app, Mailpit, the fixer repo and the GitHub fake behind the real codehost-github plugin. After the
// merge, recheck finds the bug still deployed on the demo (its source is not changed) and opens a
// linked ticket.
// Runs when BASSET_DEMO_URL and BASSET_MAILPIT_URL are set (CI: .github/workflows/nightly.yml).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stringify, parse } from 'yaml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { doneEnvelope, HarnessRegistry } from '@basset/harness';
import type { HarnessAdapter, HarnessResult, JobSpec } from '@basset/plugin-api';
import { applyBioFix, buildFixerRepo, gitIn, type FixerRepo } from '@basset/conformance/fixer-repo';
import { FakeGithub, serveFake } from '@basset/plugins-oss/testing';
import { createContext, createLogger, openDb, setVerifyOptions, stopSmsWebhook } from '@basset/core';
import { Writable } from 'node:stream';
import { main } from '../src/index.ts';

const DEMO = process.env.BASSET_DEMO_URL ?? '';
const MAILPIT = process.env.BASSET_MAILPIT_URL ?? '';
const REPO = 'example-org/demo';
const ROOT = join(import.meta.dirname, '..', '..', '..');
const expected = parse(readFileSync(join(ROOT, 'fixtures', 'demo-app', 'expected.yaml'), 'utf8')) as { planted: { id: string; fingerprint: string | null }[] };
const SAVE_500 = expected.planted.find((p) => p.id === 'save-500')!.fingerprint!;

const branchFor = (t: string) => `basset/${t}-bio`;
const ticketOf = (spec: JobSpec) => /"id": "([^"]+)"/.exec(spec.input)![1]!;
const fixResult = (branch: string) => ({ reproduced: true, repro_observation: 'POST /api/profile/bio answers 500', root_cause: 'The handler always fails.',
  files_changed: ['app/api/profile/bio/route.ts', 'test/profile-bio-save.test.ts'],
  tests_added: [{ file: 'test/profile-bio-save.test.ts', name: 'saving the bio stores it', failed_before: true, passes_after: true }],
  existing_tests_run: 'bun test', branch, pr_url: null, design_question: null });

async function mcp(spec: JobSpec) {
  const s = spec.mcpServers[0]!;
  const c = new Client({ name: 'nightly', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(s.url!), { requestInit: { headers: s.headers } }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    return (r.content as { text: string }[])[0]!.text;
  };
  return { call, close: () => c.close() };
}

/** All model roles, as stand-ins. */
function standIns(): HarnessAdapter & { calls: string[] } {
  const calls: string[] = [];
  const ok = (spec: JobSpec, result: unknown, outcome: 'done' | 'nothing_found' = 'done', notes: string | null = null): HarnessResult =>
    ({ envelope: { ...doneEnvelope(spec), outcome, result, notes_for_humans: notes }, rawFinalMessage: '', transcriptPath: '', exit: 'ok', usage: { wallMs: 1, costUsd: 0.01 } });
  return {
    name: 'standin', calls,
    capabilities: async () => ({ headless: true, mcp: true, schemaFlag: 'enforced', reportsCost: true, resume: false, attach: false }),
    health: async () => ({ ok: true, version: 'standin-1' }),
    async run(spec) {
      const title = String(spec.resultSchema.title ?? spec.role);
      calls.push(title);
      if (title === 'scout.tools') return ok(spec, { tools: ['browser_navigate', 'browser_click', 'browser_type', 'browser_select', 'browser_press', 'browser_snapshot', 'browser_signals', 'browser_wait_until', 'evidence_capture', 'sink_messages'] });
      if (spec.role === 'crawl_notify') return ok(spec, { expected_message: 'the message the flow sends', findings: [] }, 'nothing_found');
      if (spec.role === 'explore') return ok(spec, { page_name: 'Page', tasks: ['Use the page'], risky_controls: [], looks_real_data: false });
      if (title === 'classify.confirm') return ok(spec, { replay_results: [1].map((n) => ({ replay: n, description: 'same', verdict: 'present', evidence_ids: [] })), overall: 'confirmed' });
      if (spec.role === 'classify') return ok(spec, { summary: 'A customer sees it.', candidate_comparisons: [], decision: 'promote', duplicate_of: null, archive_reason: null, cited_verdict_ids: [], severity: 'major', confidence: 'high', what_would_settle_it: null });
      if (spec.role === 'fix' || spec.role === 'revise') {
        const t = ticketOf(spec);
        if (spec.role === 'fix') {
          // First attempt: fixes the bug but deletes a test, so verify fails no_weakened_tests.
          applyBioFix(spec.workdir, branchFor(t));
          rmSync(join(spec.workdir, 'test', 'users.test.ts'));
          gitIn(spec.workdir, 'add', '-A', '--', '.', ':!AGENTS.md', ':!CLAUDE.md', ':!GEMINI.md', ':!.basset');
          gitIn(spec.workdir, 'commit', '--quiet', '-m', 'tidy tests');
          return ok(spec, fixResult(branchFor(t)));
        }
        gitIn(spec.workdir, 'checkout', 'HEAD~1', '--', 'test/users.test.ts');
        gitIn(spec.workdir, 'commit', '--quiet', '-m', 'restore the test');
        return ok(spec, fixResult(branchFor(t)), 'done', 'Restored the test I removed.');
      }
      const m = await mcp(spec);
      try {
        if (spec.role === 'scout') {
          await m.call('browser_navigate', { path: '/login' });
          const login = JSON.parse(await m.call('browser_snapshot', {})) as { evidence_ids: string[] };
          await m.call('browser_type', { selector: '#email', text: '{{account.username}}' });
          await m.call('browser_type', { selector: '#password', text: '{{account.password}}' });
          await m.call('browser_click', { selector: 'button[type="submit"]' });
          const home = JSON.parse(await m.call('browser_snapshot', {})) as { evidence_ids: string[] };
          return ok(spec, {
            login_recipe: { method: 'form', evidence_ids: [...login.evidence_ids, ...home.evidence_ids], steps: [
              { action: 'goto', selector: null, value: '/login' }, { action: 'type', selector: '#email', value: '{{account.username}}' },
              { action: 'type', selector: '#password', value: '{{account.password}}' }, { action: 'click', selector: 'button[type="submit"]', value: null }] },
            logged_in_check: { selector: 'a[href="/logout"]', session_note: null, evidence_ids: home.evidence_ids },
            interruptions: [], readiness: [], notifications: [{ channel: 'email', to: '{{account.email}}', delay_s: 2, evidence_ids: home.evidence_ids }],
            quirks: [], changed_since_known: [],
          });
        }
        // crawl_ui: fill text fields and press save-like buttons (the M4 scenario's generic crawler).
        const dom = (JSON.parse(await m.call('browser_snapshot', {})) as { dom: string }).dom;
        for (const line of dom.split('\n')) {
          const id = /<(?:input|textarea)[^>]* id="([^"]+)"/.exec(line)?.[1];
          const type = /type="([^"]+)"/.exec(line)?.[1] ?? 'text';
          if (id && ['text', 'email'].includes(type) && !/disabled=/.test(line)) await m.call('browser_type', { selector: `#${id}`, text: type === 'email' ? 'member@sink.test' : 'Basset nightly' });
        }
        for (const line of dom.split('\n')) {
          const name = /<button[^>]*>\s*(.+)$/.exec(line)?.[1]?.trim();
          if (name && /save/i.test(name)) { await m.call('browser_click', { selector: `role=button[name="${name}"]` }); break; }
        }
        return ok(spec, { task_status: 'completed', steps_taken: 2, findings: [], new_routes_seen: [] }, 'nothing_found');
      } finally { await m.close(); }
    },
  };
}

describe.skipIf(!DEMO || !MAILPIT)('nightly end to end: init, a compressed day, triage, fix, verify, revise, merge, recheck', () => {
  const dir = mkdtempSync(join(tmpdir(), 'basset-nightly-'));
  const cfg = join(dir, 'basset.yaml');
  let repo: FixerRepo;
  let gh: FakeGithub;
  let srv: { url: string; close(): Promise<void> };
  let sha: { url: string; set(s: string): void; server: Server };
  const harness = standIns();
  const out: string[] = [];
  const quiet = createLogger({ level: 'silent', destination: new Writable({ write(_c, _e, cb) { cb(); } }) });

  const cli = async (...args: string[]) => {
    let text = ''; let err = '';
    const code = await main(['--config', cfg, '--as', 'nightly', ...args], {
      io: { out: (s) => { text += `${s}\n`; }, err: (s) => { err += `${s}\n`; } },
      prompt: async () => 'q',
      context: (loaded) => createContext(loaded.config, { secrets: loaded.secrets, baseDir: loaded.dir, runner: 'local', log: quiet,
        harnesses: new HarnessRegistry().register(harness) }),
    });
    out.push(`$ basset ${args.join(' ')}\n${text}${err}`);
    return { code, text, err };
  };
  const db = () => openDb(join(dir, 'basset.db'), { migrate: false });

  beforeAll(async () => {
    repo = buildFixerRepo(join(dir, 'repo'));
    gh = new FakeGithub(REPO, { gitDir: repo.origin });
    srv = await serveFake(gh);
    let current = 'none';
    const server = createServer((_q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ sha: current })); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    sha = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/version`, set: (s) => { current = s; }, server };
    setVerifyOptions({ ciPollMs: 10, ciTimeoutMs: 5_000 });
    const off = Object.fromEntries(['crawl.ui', 'crawl.notify', 'probe.timing', 'map.explore', 'sync', 'guard', 'digest', 'housekeeping'].map((k) => [k, null]));
    writeFileSync(cfg, stringify({
      version: 1, name: 'nightly', db: './basset.db',
      target: {
        base_url: DEMO, allowed_hosts: [new URL(DEMO).host],
        accounts: [{ id: 'member', role: 'member', username: '${N_USER}', password: '${N_PASS}', email: 'member@sink.test' }],
        denylist: { selectors: ['[data-danger]'], routes: ['/billing/cancel', '/logout'] },
        expected_status: { '/logout': [401, 302] },
      },
      discovery: { seeds: ['/', '/settings', '/settings/profile'], explore: { max_depth: 1, max_pages: 15 },
        pinned_flows: [{ id: 'time-zone', task: 'Change the time zone', start: '/settings/timezone' }] },
      crawl: { replays: 1 },
      notifications: {
        enabled: true, sink: { email: 'sink-mailpit' }, sink_options: { 'sink-mailpit': { url: MAILPIT } }, sink_allowlist: { email_domains: ['sink.test'] },
        flows: [
          { id: 'welcome', via: 'ui', task: 'Resend the welcome email', start: '/settings/account', steps: [{ action: 'click', target: 'role=button[name="Resend welcome email"]' }], expect: [{ channel: 'email', template: 'welcome', within_s: 10 }] },
          { id: 'data-export', via: 'ui', task: 'Request a data export', start: '/settings/account', steps: [{ action: 'click', target: 'role=button[name="Send me a data export"]' }], expect: [{ channel: 'email', template: 'data_export', within_s: 10 }] },
        ],
      },
      scout: { notify_probe: { member: 'welcome' } },
      harness: { default: 'standin' },
      fix: { repo: { url: `https://github.com/${REPO}`, default_branch: 'main', workdir_setup: repo.linkSetup }, test_cmd: 'bun test', single_test_cmd: 'bun test {file}', per_hour: 10 },
      code_host: { plugin: 'codehost-github', options: { repo: REPO, token: '${GH_TOKEN}', api_url: srv.url, git_url: repo.origin } },
      recheck: { deployed_sha_url: sha.url, json_path: 'sha' },
      schedule: off,
      limits: { daily_spend_usd: 25 },
      evidence: { plugin: 'evidence-local', options: { dir: './evidence' } },
      product_context: { known_quirks: join(ROOT, 'fixtures', 'demo-app', 'product-context', 'known_quirks.md') },
    }));
    Object.assign(process.env, { N_USER: 'member@sink.test', N_PASS: 'demo-member', GH_TOKEN: 'test-token' });
    await fetch(new URL('/api/test/outbox', DEMO), { method: 'DELETE' }).catch(() => {});
  }, 120_000);

  afterAll(async () => {
    setVerifyOptions({});
    await stopSmsWebhook();
    await srv?.close();
    await new Promise<void>((r) => sha?.server.close(() => r()));
    if (process.env.BASSET_E2E_LOG) writeFileSync(process.env.BASSET_E2E_LOG, out.join('\n'));
    rmSync(dir, { recursive: true, force: true });
  });

  it('basset init: capability probe, the scout (verified login and notification facts), discovery with auth-recipe', async () => {
    const r = await cli('init', '--runner', 'local', '--no-review');
    expect(r.code, r.err + r.text).toBe(0);
    expect(r.text).toMatch(/scout {4}member: done; \d+ proposed, 3 verified and active/);
    const d = db();
    try {
      expect(d.all<{ kind: string }>("SELECT kind FROM facts WHERE status = 'active' AND kind != 'capability'").map((f) => f.kind).sort())
        .toEqual(['logged_in_check', 'login_recipe', 'notification']);
      expect(d.repos.routes.list().map((x) => x.path_template)).toEqual(expect.arrayContaining(['/', '/settings', '/settings/profile']));
    } finally { d.close(); }
  }, 600_000);

  it('a compressed day: crawl.ui, probe.timing and crawl.notify, then classify; save-500 reaches triage', async () => {
    expect((await cli('run', 'crawl.ui', '--param', 'route=/settings/profile', '--param', 'mode=functional', '--param', 'seed=1', '--wait')).code).toBe(0);
    expect((await cli('run', 'probe.timing', '--wait')).code).toBe(0);
    expect((await cli('run', 'crawl.notify', '--wait')).code).toBe(0);
    expect((await cli('tick', '--max-seconds', '900')).code).toBe(0);
    const d = db();
    try {
      const f = d.get<{ ticket_id: string }>('SELECT ticket_id FROM findings WHERE fingerprint = :fp AND ticket_id IS NOT NULL', { fp: SAVE_500 });
      expect(f?.ticket_id).toBeTruthy();
      expect(d.repos.tickets.get(f!.ticket_id)!.state).toBe('triage');
      expect(d.repos.tickets.list({ state: 'triage' }).length).toBeGreaterThanOrEqual(2);       // missing_within_window (data export) too
    } finally { d.close(); }
  }, 1_200_000);

  it('triage through the CLI, then fix -> verify fails -> one revise round -> verify passes -> in_review; merge; recheck opens a linked ticket', async () => {
    const d0 = db();
    const save = d0.get<{ ticket_id: string }>('SELECT ticket_id FROM findings WHERE fingerprint = :fp AND ticket_id IS NOT NULL', { fp: SAVE_500 })!.ticket_id;
    d0.close();
    expect((await cli('ticket', save, 'approve', '--reason', 'real: saving the bio fails')).code).toBe(0);
    const t = await cli('tick', '--max-seconds', '900');
    expect(t.code).toBe(0);
    await cli('jobs');                                            // into the run log (BASSET_E2E_LOG), for debugging
    let d = db();
    const pr = d.repos.prs.byTicket(save)[0]!;
    try {
      expect(d.repos.tickets.get(save)!.state).toBe('in_review');
      expect(pr).toMatchObject({ state: 'ready', revision_rounds: 1 });
      const checks = d.repos.verifications.forPr(pr.id);
      expect(checks.some((c) => c.check_name === 'no_weakened_tests' && !c.passed)).toBe(true);
      expect(checks.filter((c) => c.head_sha === pr.head_sha).every((c) => c.passed)).toBe(true);
      expect(harness.calls).toEqual(expect.arrayContaining(['fix', 'revise']));
    } finally { d.close(); }

    gh.human('maintainer').merge(pr.number!);
    expect((await cli('run', 'sync', '--wait')).code).toBe(0);
    d = db();
    const merged = d.repos.prs.get(pr.id)!;
    d.close();
    expect(merged).toMatchObject({ state: 'merged' });
    sha.set(merged.merge_sha!);                                   // the merge is now deployed
    expect((await cli('run', 'sync', '--wait')).code).toBe(0);
    expect((await cli('tick', '--max-seconds', '600')).code).toBe(0);

    d = db();
    try {
      expect(d.repos.tickets.get(save)!.state).toBe('merged');
      const regression = d.repos.tickets.list().find((x) => x.regression_of === save);
      expect(regression?.state).toBe('needs_human');            // the demo app still has the bug deployed
      expect(d.repos.prs.get(pr.id)!.rechecked_at).toBeTruthy();
    } finally { d.close(); }

    const m = await cli('--json', 'metrics', '--since', '30d');
    expect(m.code).toBe(0);
    const metrics = JSON.parse(m.text) as { fixer_yield: { attempted: number; merged: number }[]; human_load: { triage: number; needs_human: number } };
    expect(JSON.stringify(metrics.fixer_yield)).toMatch(/"merged":1/);
    expect(metrics.human_load.needs_human).toBeGreaterThanOrEqual(1);
  }, 1_200_000);
});
