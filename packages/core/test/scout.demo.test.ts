// The scout against fixtures/demo-app (runs when BASSET_DEMO_URL is set; notification facts also
// need BASSET_MAILPIT_URL). A scripted scout drives Basset's real MCP browser tools with
// placeholders; code then validates and verifies: the login recipe is replayed in a fresh context,
// readiness selectors are waited for, a made-up interruption stays unverified, a quirk waits for a
// person, and the notify_probe flow proves the notification fact. Only verified facts go active;
// auth-recipe then signs crawlers in with the learned recipe, and nothing secret is written.
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { doneEnvelope, HarnessRegistry } from '@basset/harness';
import type { HarnessAdapter, HarnessResult, JobSpec } from '@basset/plugin-api';
import {
  createContext, Facts, openBrowserJob, parseConfig, runProbe, runScout, scoutRefreshHandler, notesFor, stopSmsWebhook,
  type CoreContext, type JobContext,
} from '../src/index.ts';
import { silentLog } from './helpers.ts';

const DEMO = process.env.BASSET_DEMO_URL ?? '';
const MAILPIT = process.env.BASSET_MAILPIT_URL ?? '';
const PASSWORD = 'demo-member';

/** The scout stand-in: signs in with placeholders through the MCP browser tools and reports facts. */
export function scriptedScout(o: { loginWorks?: boolean } = {}): HarnessAdapter & { inputs: string[]; typed: string[] } {
  const inputs: string[] = []; const typed: string[] = [];
  return {
    name: 'scripted', inputs, typed,
    capabilities: async () => ({ headless: true, mcp: true, schemaFlag: 'enforced', reportsCost: false, resume: false, attach: false }),
    health: async () => ({ ok: true, version: 'scripted-1' }),
    async run(spec: JobSpec): Promise<HarnessResult> {
      inputs.push(spec.input);
      const ok = (result: unknown): HarnessResult => ({ envelope: { ...doneEnvelope(spec), result }, rawFinalMessage: '', transcriptPath: '', exit: 'ok', usage: { wallMs: 1 } });
      if (spec.resultSchema.title === 'scout.tools') return ok({ tools: ['mcp__basset__browser_navigate', 'mcp__basset__browser_click', 'mcp__basset__browser_type',
        'mcp__basset__browser_select', 'mcp__basset__browser_press', 'mcp__basset__browser_snapshot', 'mcp__basset__browser_signals', 'mcp__basset__browser_wait_until',
        'mcp__basset__evidence_capture', 'mcp__basset__sink_messages'] });
      const s = spec.mcpServers[0]!;
      const c = new Client({ name: 'scripted-scout', version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL(s.url!), { requestInit: { headers: s.headers } }));
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await c.callTool({ name, arguments: args });
        return { isError: Boolean(r.isError), text: (r.content as { text: string }[])[0]!.text };
      };
      try {
        await call('browser_navigate', { path: '/login' });
        const login = JSON.parse((await call('browser_snapshot', {})).text) as { evidence_ids: string[]; dom: string };
        const literal = await call('browser_type', { selector: '#password', text: 'my {{account.password}} plus text' });
        typed.push(literal.text);
        await call('browser_type', { selector: '#email', text: '{{account.username}}' });
        await call('browser_type', { selector: '#password', text: o.loginWorks === false ? '{{account.email}}' : '{{account.password}}' });
        const filled = JSON.parse((await call('browser_snapshot', {})).text) as { dom: string };
        typed.push(filled.dom);
        await call('browser_click', { selector: 'button[type="submit"]' });
        const home = JSON.parse((await call('browser_snapshot', {})).text) as { evidence_ids: string[] };
        await call('browser_navigate', { path: '/team' });
        const team = JSON.parse((await call('browser_snapshot', {})).text) as { evidence_ids: string[] };
        const ev = [...login.evidence_ids, ...home.evidence_ids];
        return ok({
          login_recipe: { method: 'form', evidence_ids: ev, steps: [
            { action: 'goto', selector: null, value: '/login' },
            { action: 'type', selector: '#email', value: '{{account.username}}' },
            { action: 'type', selector: '#password', value: o.loginWorks === false ? '{{account.email}}' : '{{account.password}}' },
            { action: 'click', selector: 'button[type="submit"]', value: null },
          ] },
          logged_in_check: { selector: 'a[href="/logout"]', session_note: null, evidence_ids: home.evidence_ids },
          interruptions: [{ name: 'Cookie banner', dismiss_selector: '#cookie-accept', persists_after_dismiss: true, evidence_ids: home.evidence_ids }],
          readiness: [{ route: '/team', ready_selector: 'h1', gone_selector: null, evidence_ids: team.evidence_ids }],
          notifications: [{ channel: 'email', to: '{{account.email}}', delay_s: 2, evidence_ids: home.evidence_ids }],
          quirks: [{ note: 'The activity feed reads "never synced" on staging', route: '/activity', evidence_ids: team.evidence_ids },
            { note: 'Cites nothing', route: null, evidence_ids: ['ev_made_up'] }],
          changed_since_known: [],
        });
      } finally { await c.close(); }
    },
  };
}

describe.skipIf(!DEMO)('the scout against the demo app', () => {
  let ctx: CoreContext;
  let scout: ReturnType<typeof scriptedScout>;
  const dir = mkdtempSync(join(tmpdir(), 'basset-scout-'));
  const jobCtx = (kind = 'scout.refresh', subject: string | null = 'member'): JobContext => {
    const { job } = ctx.queue.enqueue({ kind, subject, dedupeKey: `t:${Math.random()}`, createdBy: 'test' });
    return { ...ctx, job, params: {}, actor: `job:${job.id}`, signal: new AbortController().signal };
  };

  beforeAll(async () => {
    const config = parseConfig({
      version: 1, name: 'scout', db: join(dir, 'basset.db'),
      target: {
        base_url: DEMO, allowed_hosts: [new URL(DEMO).host],
        accounts: [{ id: 'member', role: 'member', username: 'member@sink.test', password: '${P}', email: 'member@sink.test' }],
        denylist: { selectors: ['[data-danger]'], routes: ['/billing/cancel'] },
      },
      notifications: MAILPIT ? {
        enabled: true, sink: { email: 'sink-mailpit' }, sink_options: { 'sink-mailpit': { url: MAILPIT } },
        sink_allowlist: { email_domains: ['sink.test'] },
        flows: [{ id: 'welcome', via: 'ui', task: 'Resend the welcome email', start: '/settings/account',
          steps: [{ action: 'click', target: 'role=button[name="Resend welcome email"]' }], expect: [{ channel: 'email', template: 'welcome', within_s: 10 }] }],
      } : {},
      scout: { notify_probe: MAILPIT ? { member: 'welcome' } : {} },
      harness: { default: 'scripted' },
      evidence: { plugin: 'evidence-local', options: { dir: join(dir, 'evidence') } },
    }, { P: PASSWORD }).config;
    scout = scriptedScout();
    ctx = createContext(config, { runner: 'local', log: silentLog(), harnesses: new HarnessRegistry().register(scout), baseDir: dir, secrets: [PASSWORD] });
  }, 60_000);
  afterAll(async () => { await stopSmsWebhook(); await ctx?.mcp?.close(); ctx?.db.close(); });

  it('the capability probe checks the harness (and its tools), MCP, the browser and the sinks, as active capability facts', async () => {
    const p = await runProbe(jobCtx(), { sandbox: false });
    expect(p.failed, JSON.stringify(p.failed)).toEqual([]);
    expect(p.checks.map((c) => c.name)).toEqual(expect.arrayContaining(['harness scripted', 'mcp', 'browser', ...(MAILPIT ? ['sink email sink-mailpit'] : [])]));
    const caps = new Facts(ctx.db).active(null, ['capability']);
    expect(caps.map((f) => f.key)).toEqual(expect.arrayContaining(['harness:scripted', 'mcp', 'browser']));
    if (MAILPIT) expect(JSON.parse(caps.find((f) => f.key === 'sink:email:sink-mailpit')!.value).value.delivery).toBe('tested');
  }, 120_000);

  it('only verified facts go active: login (replayed fresh), readiness, notification; a made-up banner and a quirk wait', async () => {
    const s = await runScout(jobCtx(), 'member', { reason: 'init' });
    expect(s.outcome).toBe('done');
    // Placeholders only: a literal mixed with a placeholder is refused, and the password never shows in the DOM.
    expect(scout.typed[0]).toMatch(/refused: placeholder/);
    expect(scout.typed[1]).not.toContain(PASSWORD);
    expect(scout.inputs.at(-1)).toContain('"notify_probe"');
    expect(s.rejected.map((r) => r.what)).toEqual(['quirk 2']);
    const facts = new Facts(ctx.db);
    const active = facts.active('member').filter((f) => f.kind !== 'capability');
    expect(active.map((f) => f.kind).sort()).toEqual(['logged_in_check', 'login_recipe', ...(MAILPIT ? ['notification'] : []), 'readiness'].sort());
    expect(active.every((f) => f.verified_at && /^verified/.test(f.verify_detail!))).toBe(true);
    const proposed = facts.list({ status: 'proposed' });
    expect(proposed.map((f) => f.kind).sort()).toEqual(['interruption', 'quirk', ...(MAILPIT ? [] : ['notification'])].sort());
    expect(proposed.find((f) => f.kind === 'interruption')!.verify_detail).toMatch(/did not appear/);
    expect(s.loginActive).toBe(true);
    // Recipes and notes never hold the password.
    expect(ctx.db.all<{ value: string }>('SELECT value FROM facts').some((r) => r.value.includes(PASSWORD))).toBe(false);
    for (const f of readdirSync(join(dir, '.basset', 'notes'))) expect(readFileSync(join(dir, '.basset', 'notes', f), 'utf8')).not.toContain(PASSWORD);
    expect(notesFor(ctx.db, ctx.config, 'crawl_ui', 'member').text).toContain('a[href="/logout"]');
  }, 300_000);

  it('auth-recipe (no target.auth) signs crawlers in with the verified recipe; the session waits on readiness', async () => {
    const runId = ctx.db.repos.runs.start({ jobId: jobCtx('crawl.ui', 'app').job.id, role: 'test' });
    const bj = await openBrowserJob(ctx, { runId, actor: 'test', record: false });
    try {
      await bj.session.navigate('/team');
      expect(new URL(bj.job.page.url()).pathname).toBe('/team');
      expect(await bj.auth.isLoggedIn(bj.job.page)).toBe(true);
    } finally { await bj.close(); }
  }, 120_000);

  it('scout.refresh keeps the active recipe when a refreshed one does not verify, and pauses nothing while a login is active', async () => {
    const before = new Facts(ctx.db).activeOne('login_recipe', 'member', 'login')!.id;
    const bad = scriptedScout({ loginWorks: false });
    const c2 = { ...ctx, harnesses: new HarnessRegistry().register(bad) };
    const { job } = ctx.queue.enqueue({ kind: 'scout.refresh', subject: 'member', dedupeKey: 'scout.refresh:member', params: { reason: 'test' }, createdBy: 'test' });
    const r = await scoutRefreshHandler.handle(job, { ...c2, job, params: { reason: 'test' }, actor: `job:${job.id}`, signal: new AbortController().signal });
    expect(r.summary).toMatch(/role member/);
    expect(new Facts(ctx.db).activeOne('login_recipe', 'member', 'login')!.id).toBe(before);
    expect(ctx.controls.accountRolePaused('member')).toBe(false);
  }, 300_000);
});
