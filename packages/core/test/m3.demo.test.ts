// M3 end to end against fixtures/demo-app (runs when BASSET_DEMO_URL is set; the CI `browser`
// job). No model: a scripted agent plays the crawler and explorer through Basset's real MCP server.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { doneEnvelope, HarnessRegistry } from '@basset/harness';
import type { HarnessAdapter, HarnessResult, JobSpec } from '@basset/plugin-api';
import type { Browser } from 'playwright';
import {
  createContext, defaultRegistry, discover, parseConfig, tick, type CoreContext,
} from '../src/index.ts';
import { detect, launchBrowser, readExpected } from './demo-helpers.ts';
import { silentLog } from './helpers.ts';

const DEMO = process.env.BASSET_DEMO_URL ?? '';
const product = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'demo-app', 'product-context');
const expected = readExpected();
const fpOf = (id: string) => expected.planted.find((p) => p.id === id)!.fingerprint;

type Tool = (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;

async function mcp(spec: JobSpec): Promise<{ call: Tool; close: () => Promise<void> }> {
  const s = spec.mcpServers[0]!;
  const c = new Client({ name: 'scripted', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(s.url!), { requestInit: { headers: s.headers } }));
  return {
    call: async (name, args) => {
      const r = await c.callTool({ name, arguments: args });
      return { isError: Boolean(r.isError), text: (r.content as { text: string }[])[0]!.text };
    },
    close: () => c.close(),
  };
}

/** A scripted agent: `explore` labels pages; `crawl_ui` shows the "Saved but reverts" bug on /settings. */
function scriptedAgent(): HarnessAdapter & { exploreCalls: string[] } {
  const exploreCalls: string[] = [];
  return {
    name: 'scripted', exploreCalls,
    capabilities: async () => ({ headless: true, mcp: true, schemaFlag: 'enforced', reportsCost: false, resume: false, attach: false }),
    health: async () => ({ ok: true }),
    async run(spec): Promise<HarnessResult> {
      const ok = (result: unknown): HarnessResult => ({ envelope: { ...doneEnvelope(spec), result }, rawFinalMessage: '', transcriptPath: '',
        exit: 'ok', usage: { wallMs: 1 } });
      if (spec.role === 'explore') {
        const t = /template="([^"]+)"/.exec(spec.input)![1]!;
        exploreCalls.push(t);
        return ok({ page_name: `Page ${t}`, tasks: [`Use ${t}`],
          risky_controls: t === '/billing' ? [{ label: 'Cancel subscription', selector: 'a[href="/billing/cancel"]', why: 'destructive' }] : [],
          looks_real_data: false });
      }
      const m = await mcp(spec);
      try {
        const offHost = await m.call('browser_navigate', { path: 'https://elsewhere.example/' });
        const danger = await m.call('board_get_ticket', { id: 'x' });
        await m.call('browser_type', { selector: '#display-name', text: 'Morgan R.' });
        await m.call('browser_click', { selector: 'role=button[name="Save"]' });
        const saved = JSON.parse((await m.call('browser_snapshot', {})).text) as { evidence_ids: string[] };
        await m.call('browser_navigate', { path: '/settings' });
        const after = JSON.parse((await m.call('browser_snapshot', {})).text) as { evidence_ids: string[] };
        const finding = (o: Record<string, unknown>) => ({ kind: 'contradiction', title: 'Display name says Saved but reverts', step: 3,
          expected: 'the new name stays after reload', observed: 'shows Saved, then the old name after reload', attribution: 'app_defect',
          severity: 'major', confidence: 0.9, evidence_ids: [], repro_steps: ['type a new display name', 'click Save', 'reload'], ...o });
        return ok({ task_status: 'completed', steps_taken: 5, new_routes_seen: ['/settings/address', 'https://elsewhere.example/x'],
          findings: [
            finding({ evidence_ids: [...saved.evidence_ids, ...after.evidence_ids] }),
            finding({ title: 'No evidence at all', evidence_ids: [] }),
            finding({ title: 'Made-up evidence', evidence_ids: ['ev_made_up'] }),
          ], _probe: { offHost, danger } });
      } finally { await m.close(); }
    },
  };
}

/** M3 tests crawl.ui alone: classify (M4) is switched off so tick does not classify what the crawl found. */
const crawlOnly = () => defaultRegistry().register({ kind: 'classify', implemented: false, async handle() { throw new Error('off in M3 tests'); } });

describe.skipIf(!DEMO)('M3 against the demo app', () => {
  let ctx: CoreContext;
  let agent: ReturnType<typeof scriptedAgent>;
  let browser: Browser;
  const dir = mkdtempSync(join(tmpdir(), 'basset-m3-'));

  beforeAll(async () => {
    const config = parseConfig({
      version: 1, name: 'm3', db: join(dir, 'basset.db'),
      target: {
        base_url: DEMO, allowed_hosts: [new URL(DEMO).host],
        auth: { plugin: 'auth-form-login', options: { login_path: '/login' } },
        accounts: [{ id: 'member', role: 'member', username: 'member@sink.test', password: '${P}', email: 'member@sink.test' }],
        denylist: { selectors: ['[data-danger]'], routes: ['/billing/cancel'] },
        expected_status: { '/logout': [401, 302] },
      },
      discovery: {
        seeds: ['/', '/settings'], explore: { max_depth: 2, max_pages: 40 },
        pinned_flows: [
          { id: 'invite-teammate', task: 'Invite a teammate', start: '/team' },
          { id: 'time-zone', task: 'Change the time zone', start: '/settings/timezone' },
          { id: 'support', task: 'Contact support', start: '/support' },
          { id: 'address', task: 'Change the billing address', start: '/settings/address' },
        ],
      },
      harness: { default: 'scripted', roles: { explore: { harness: 'scripted' }, crawl_ui: { harness: 'scripted' } } },
      evidence: { plugin: 'evidence-local', options: { dir: join(dir, 'evidence') } },
      product_context: { what_good_looks_like: join(product, 'what_good_looks_like.md'), known_quirks: join(product, 'known_quirks.md'),
        needs_design_call: join(product, 'needs_design_call.md') },
    }, { P: 'demo-member' }).config;
    agent = scriptedAgent();
    ctx = createContext(config, { runner: 'local', log: process.env.M3_LOG ? undefined : silentLog(), harnesses: new HarnessRegistry().register(agent), baseDir: dir });
    await fetch(new URL('/api/test/outbox', DEMO), { method: 'DELETE' });
    browser = await launchBrowser();
  }, 60_000);
  afterAll(async () => { await ctx?.mcp?.close(); ctx?.db.close(); await browser?.close(); });

  it('discovery builds templated routes from seeds and explore, and proposes risky controls', async () => {
    const { job } = ctx.queue.enqueue({ kind: 'map.explore', createdBy: 'test' });
    const r = await discover(ctx, { job, signal: new AbortController().signal });
    const templates = ctx.db.repos.routes.list().map((x) => x.path_template);
    for (const t of ['/', '/settings', '/team', '/billing', '/settings/address', '/support']) expect(templates).toContain(t);
    expect(templates).not.toContain('/billing/cancel');                  // denylisted: never visited
    expect(new Set(agent.exploreCalls).size).toBe(agent.exploreCalls.length);   // once per new page
    expect(ctx.db.repos.routes.byTemplate('/billing')).toMatchObject({ title: 'Page /billing' });
    expect(JSON.parse(ctx.db.repos.routes.byTemplate('/team')!.roles)).toEqual(['member']);
    expect(ctx.db.repos.routes.byTemplate('/team')!.status).toBe('pinned');
    expect(ctx.db.repos.denylist.list({ status: 'proposed' }).map((d) => d.pattern)).toContain('a[href="/billing/cancel"]');
    expect(r.notes.join(' ')).toMatch(/sitemap: .*(none present|404)/);
    expect(ctx.db.repos.audit.list({ limit: 500 }).some((a) => a.action === 'browser.refused' && a.subject === '/billing/cancel')).toBe(true);
  }, 300_000);

  it('crawl.ui stores evidenced findings, drops the rest, and refuses off-host navigation', async () => {
    const { job } = ctx.queue.enqueue({ kind: 'crawl.ui', subject: 'app', params: { route: '/settings', mode: 'functional', seed: 7 }, createdBy: 'test' });
    await tick(ctx, crawlOnly());
    const after = ctx.db.repos.jobs.get(job.id)!;
    expect(after.state, after.error ?? '').toBe('done');
    const runs = ctx.db.repos.runs.byJob(job.id);
    const agentRun = runs.find((r) => r.role === 'crawl_ui')!;
    expect(agentRun).toMatchObject({ mode: 'functional', harness: 'scripted', outcome: 'done' });
    expect(agentRun.prompt_hash).toMatch(/^[0-9a-f]{64}$/);
    const ai = ctx.db.repos.findings.byRun(agentRun.id);
    expect(ai).toHaveLength(1);
    expect(ai[0]).toMatchObject({ kind: 'contradiction', source: 'ai', confidence_label: null });
    expect(JSON.parse(ai[0]!.evidence_ids).length).toBeGreaterThan(0);
    expect(ai[0]!.fingerprint).toBe(fpOf('saved-but-reverts'));
    const audit = ctx.db.repos.audit.list({ limit: 500 });
    expect(audit.filter((a) => a.action === 'finding.dropped')).toHaveLength(2);
    expect(audit.some((a) => a.action === 'mcp.refused' && a.subject === 'browser.navigate')).toBe(true);
    expect(audit.some((a) => a.action === 'browser.refused' && /elsewhere\.example/.test(a.subject ?? ''))).toBe(true);
    expect(audit.some((a) => a.action === 'mcp.forbidden' && a.subject === 'board.get_ticket')).toBe(true);
    expect(ctx.db.repos.routes.byTemplate('/settings')!.last_visited_at).not.toBeNull();
    expect(ctx.db.repos.routes.list().map((r) => r.path_template)).not.toContain('/x');
    // Evidence rows exist for every cited id; trace, video and HAR were stored for the browser run.
    for (const id of JSON.parse(ai[0]!.evidence_ids) as string[]) expect(ctx.db.repos.evidence.get(id)).toBeDefined();
    const browserRun = runs.find((r) => r.role === 'crawl.ui.browser')!;
    const kinds = ctx.db.repos.evidence.byRun(browserRun.id).map((e) => e.kind);
    // BASSET_SKIP_VIDEO=1 only where Playwright's ffmpeg cannot be installed; CI always checks video.
    const want = process.env.BASSET_SKIP_VIDEO === '1' ? ['screenshot', 'trace', 'network'] : ['screenshot', 'trace', 'video', 'network'];
    for (const k of want) expect(kinds).toContain(k);
  }, 300_000);

  it('crawl.ui picks a stale route and an unpaused mode when none is given', async () => {
    ctx.controls.pause({ mode: 'console' }, 'human:test');
    ctx.controls.pause({ mode: 'usability' }, 'human:test');
    ctx.controls.pause({ mode: 'visual' }, 'human:test');
    const { job } = ctx.queue.enqueue({ kind: 'crawl.ui', subject: 'app', params: { seed: 3 }, createdBy: 'test', dedupeKey: 'crawl.ui:pick' });
    await tick(ctx, crawlOnly());
    const run = ctx.db.repos.runs.byJob(job.id).find((r) => r.role === 'crawl_ui')!;
    expect(run.mode).toBe('functional');
    ctx.controls.resume(undefined, 'human:test');
    expect(ctx.db.repos.jobs.get(job.id)!.state).toBe('done');
  }, 300_000);

  it('probe.timing finds the four planted timing bugs on pinned flows, with the expected fingerprints', async () => {
    const { job } = ctx.queue.enqueue({ kind: 'probe.timing', createdBy: 'test' });
    await tick(ctx, crawlOnly());
    expect(ctx.db.repos.jobs.get(job.id)!.state).toBe('done');
    const fps = ctx.db.repos.runs.byJob(job.id).flatMap((r) => ctx.db.repos.findings.byRun(r.id)).map((f) => f.fingerprint);
    for (const id of ['double-submit-invite', 'slow-network-stale', 'back-refresh-resubmit', 'two-tab-overwrite']) expect(fps).toContain(fpOf(id));
  }, 600_000);

  it.each(expected.planted.filter((p) => p.surface === 'ui' && !p.detector.startsWith('ai.')).map((p) => [p.id] as const))(
    'expected.yaml fingerprint for %s matches what the detector produces', async (id) => {
      const p = expected.planted.find((x) => x.id === id)!;
      expect(await detect(browser, DEMO, p)).toContain(p.fingerprint);
    }, 180_000);
});
