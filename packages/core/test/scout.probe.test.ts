// The capability probe's failure paths (architecture "Stage 1: capability probe"), offline: no
// network, no Docker, no harness CLI, no browser. Every outside call goes through ProbeOptions.deps
// and the harness is a FakeHarness, so each check can be broken on purpose and its fix-it line checked.
import { afterEach, describe, expect, it } from 'vitest';
import { doneEnvelope, FakeHarness, HarnessRegistry, type FakeScript } from '@basset/harness';
import { toolsForRole, type HarnessAdapter, type MessageSink } from '@basset/plugin-api';
import {
  assertNoSecret, Facts, runProbe, type CoreContext, type JobContext, type ProbeCheck, type ProbeDeps, type ProbeOptions,
} from '../src/index.ts';
import { testContext, testEnv } from './helpers.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const EMAIL = 'member@sink.test';
const PHONE = '+15005550006';
const SCOUT_TOOLS = toolsForRole('scout');

/** A FakeHarness whose health() is scripted too. */
function fakeCli(script: FakeScript, healthy: Awaited<ReturnType<HarnessAdapter['health']>> = { ok: true, version: 'fake 1.0' }): FakeHarness {
  const h = new FakeHarness(script);
  (h as { health: HarnessAdapter['health'] }).health = async () => healthy;
  return h;
}

const listing = (tools: string[]): FakeScript => (spec) => ({ envelope: doneEnvelope(spec, { tools }) });

function jobCtx(o: { config?: Record<string, unknown>; harness?: FakeHarness; mcp?: CoreContext['mcp'] } = {}): JobContext {
  const c = testContext({ harness: { default: 'fake' }, ...o.config });
  cleanups.push(c.cleanup);
  const harness = o.harness ?? fakeCli(listing(SCOUT_TOOLS));
  const { job } = c.queue.enqueue({ kind: 'scout.refresh', dedupeKey: `probe:${Math.random()}`, createdBy: 'test' });
  return { ...c, harnesses: new HarnessRegistry().register(harness), secrets: [testEnv.T_PASS], mcp: o.mcp,
    job, params: {}, actor: `job:${job.id}`, signal: new AbortController().signal };
}

/** A browser that loads base_url with the given status. */
function browserAt(status: number): ProbeDeps['launchBrowser'] {
  return async () => ({ newPage: async () => ({ goto: async () => ({ status: () => status }) }), close: async () => {} });
}

/** deps where every outside call succeeds, overridden per test. */
function deps(over: Partial<ProbeDeps> = {}): Partial<ProbeDeps> {
  return {
    launchBrowser: browserAt(200),
    lookup: async () => ({ address: '127.0.0.1' }),
    fetch: async () => ({ ok: true }),
    git: async () => ({ code: 0, out: 'abc123\trefs/heads/main\n' }),
    sandbox: () => ({ exec: async () => ({ output: 'blocked' }) }),
    ...over,
    limits: { sinkDelivery: 60, sinkPoll: 10, ...over.limits },
  };
}

const probe = (ctx: JobContext, o: ProbeOptions = {}) => runProbe(ctx, { ...o, deps: o.deps ?? deps() });
const named = (r: { checks: ProbeCheck[] }, name: string) => r.checks.find((c) => c.name === name);

/** A sink that never captures anything, or that captures whatever was sent to it. */
function sink(o: { captures?: boolean } = {}): MessageSink & { sent: { to: string; marker: string }[] } {
  const sent: { to: string; marker: string }[] = [];
  return {
    sent,
    list: async (q) => (o.captures ? sent.filter((m) => m.to === q.to).map((m, i) => ({ id: String(i), to: m.to, subject: m.marker })) : []) as never,
    get: async (id) => ({ id, raw: sent[Number(id)]!.marker, subject: sent[Number(id)]!.marker }) as never,
  };
}

const notifyConfig = (sinkIds: { email?: string; sms?: string }) => ({
  notifications: { enabled: true, sink: { email: sinkIds.email ?? null, sms: sinkIds.sms ?? null } },
  target: {
    base_url: 'http://localhost:3100', allowed_hosts: ['localhost:3100'],
    auth: { plugin: 'auth-form-login', options: { login_path: '/login' } },
    accounts: [{ id: 'member', role: 'member', username: '${T_USER}', password: '${T_PASS}', email: EMAIL, phone: PHONE }],
  },
});

describe('capability probe: harness', () => {
  it('fails when health() is not ok, with a fix that names the CLI', async () => {
    const ctx = jobCtx({ harness: fakeCli(listing(SCOUT_TOOLS), { ok: false, detail: 'not signed in' }) });
    const r = await probe(ctx, { only: ['harness'] });
    const c = named(r, 'harness fake')!;
    expect(c).toMatchObject({ ok: false, detail: 'not signed in' });
    expect(c.fix).toMatch(/install the fake CLI/);
    expect(r.failed).toContain(c);
  });

  it('fails when the tool listing is missing an expected tool, and names it', async () => {
    const missing = SCOUT_TOOLS[SCOUT_TOOLS.length - 1]!;
    const ctx = jobCtx({ harness: fakeCli(listing(SCOUT_TOOLS.filter((t) => t !== missing))) });
    const r = await probe(ctx, { only: ['harness'] });
    const c = named(r, 'harness fake tools')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toBe(`cannot see ${missing}`);
    expect(c.value).toMatchObject({ missing_tools: [missing] });
  });

  it('accepts MCP-prefixed tool names (passing listing stays unchanged)', async () => {
    const ctx = jobCtx({ harness: fakeCli(listing(SCOUT_TOOLS.map((t) => `mcp__basset__${t.replace(/\./g, '_')}`))) });
    const r = await probe(ctx, { only: ['harness'] });
    expect(named(r, 'harness fake')).toMatchObject({ ok: true, detail: 'fake 1.0, signed in, schema enforced' });
  });

  it('fails when the tool-listing run ends failed, with the outcome in detail', async () => {
    const ctx = jobCtx({ harness: fakeCli(() => ({ envelope: null, exit: 'crashed' })) });
    const r = await probe(ctx, { only: ['harness'] });
    expect(named(r, 'harness fake tools')).toMatchObject({ ok: false, detail: 'the tool-listing run ended failed' });
  });

  it('fails when the tool-listing run times out (harness.timeout_s.scout), with the outcome in detail', async () => {
    const ctx = jobCtx({ config: { harness: { default: 'fake', timeout_s: { scout: 1 } } },
      harness: fakeCli(() => ({ delayMs: 60_000, envelope: null })) });
    const t0 = Date.now();
    const r = await probe(ctx, { only: ['harness'] });
    const c = named(r, 'harness fake tools')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toMatch(/ended timeout/);
    expect(c.detail).toMatch(/timed out after 1 s/);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

describe('capability probe: mcp', () => {
  function fakeMcp(): NonNullable<CoreContext['mcp']> {
    return { attach: async () => ({ name: 'basset', url: 'http://basset-mcp:4319/mcp', headers: { authorization: 'Bearer x' } }), detach: () => {} } as never;
  }

  it('fails when the scout token answers a tool outside the scout set', async () => {
    const ctx = jobCtx({ mcp: fakeMcp() });
    const r = await probe(ctx, { only: ['mcp'], deps: deps({ probeMcpServer: async () => ({ listed: [], responds: [...SCOUT_TOOLS, 'fix.open_pr'], forbidden: [] }) }) });
    const c = named(r, 'mcp')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('fix.open_pr');
    expect(c.fix).toMatch(/role tokens/);
  });

  it('fails when the scout token does not answer a tool inside the scout set', async () => {
    const ctx = jobCtx({ mcp: fakeMcp() });
    const r = await probe(ctx, { only: ['mcp'], deps: deps({ probeMcpServer: async () => ({ listed: [], responds: SCOUT_TOOLS.slice(1), forbidden: ['fix.open_pr'] }) }) });
    expect(named(r, 'mcp')).toMatchObject({ ok: false });
    const ok = await probe(ctx, { only: ['mcp'], deps: deps({ probeMcpServer: async () => ({ listed: [], responds: SCOUT_TOOLS, forbidden: ['fix.open_pr'] }) }) });
    expect(named(ok, 'mcp')).toMatchObject({ ok: true });
  });
});

describe('capability probe: browser', () => {
  it('fails when base_url answers 503, with the start-the-app fix', async () => {
    const ctx = jobCtx();
    const r = await probe(ctx, { only: ['browser'], deps: deps({ launchBrowser: browserAt(503) }) });
    const c = named(r, 'browser')!;
    expect(c).toMatchObject({ ok: false, detail: 'http://localhost:3100 answered 503' });
    expect(c.fix).toMatch(/start the target app/);
  });

  it('fails when the browser cannot launch, with the start-the-app fix', async () => {
    const ctx = jobCtx();
    const r = await probe(ctx, { only: ['browser'], deps: deps({ launchBrowser: async () => { throw new Error('Executable doesn\'t exist'); } }) });
    const c = named(r, 'browser')!;
    expect(c).toMatchObject({ ok: false, detail: 'Executable doesn\'t exist' });
    expect(c.fix).toMatch(/start the target app/);
  });

  it('fails naming a third_party_hosts entry that does not resolve', async () => {
    const ctx = jobCtx({ config: { target: { base_url: 'http://localhost:3100', allowed_hosts: ['localhost:3100'], third_party_hosts: ['cdn.example.test', 'nope.invalid:443'],
      accounts: [{ id: 'member', role: 'member', username: '${T_USER}', password: '${T_PASS}' }] } } });
    const looked: string[] = [];
    const r = await probe(ctx, { only: ['browser'], deps: deps({ lookup: async (h) => { looked.push(h); if (h === 'nope.invalid') throw new Error('ENOTFOUND'); return {}; } }) });
    expect(looked).toEqual(['cdn.example.test', 'nope.invalid']);
    expect(named(r, 'browser')).toMatchObject({ ok: false, detail: 'cannot resolve nope.invalid:443', value: { status: 200, unresolved: ['nope.invalid:443'] } });
  });

  it('fails within its time limit when the browser never launches', async () => {
    const ctx = jobCtx();
    const t0 = Date.now();
    const r = await probe(ctx, { only: ['browser'], deps: deps({ launchBrowser: () => new Promise(() => {}), limits: { browser: 50 } }) });
    expect(named(r, 'browser')).toMatchObject({ ok: false, detail: 'browser timed out after 0.05 s' });
    expect(named(r, 'browser')!.fix).toMatch(/start the target app/);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('fails within its time limit when the page never loads', async () => {
    const ctx = jobCtx();
    let closed = false;
    const r = await probe(ctx, { only: ['browser'], deps: deps({ limits: { browser: 50 },
      launchBrowser: async () => ({ newPage: async () => ({ goto: () => new Promise(() => {}) }), close: async () => { closed = true; } }) }) });
    expect(named(r, 'browser')).toMatchObject({ ok: false, detail: 'browser timed out after 0.05 s' });
    expect(closed).toBe(true);
  });
});

describe('capability probe: sinks', () => {
  it('fails the Mailpit sink when no message arrives in time, naming the account id and never the address', async () => {
    const ctx = jobCtx({ config: notifyConfig({ email: 'sink-mailpit' }) });
    const s = sink();
    const sent: string[] = [];
    const r = await probe(ctx, { only: ['sinks'], deps: deps({
      notifySinks: async () => ({ email: s, sms: null, emailId: 'sink-mailpit', smsId: null }),
      fetch: async (url) => { sent.push(url); return { ok: true }; },
    }) });
    expect(sent).toEqual(['http://localhost:8025/api/v1/send']);
    const c = named(r, 'sink email sink-mailpit')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toMatch(/sink address of member within 0.06 s/);
    expect(c.fix).toMatch(/sink-mailpit/);
    expect(JSON.stringify(r)).not.toContain(EMAIL);
    const rows = JSON.stringify(new Facts(ctx.db, []).list({ kind: 'capability' }));
    expect(rows).toContain('sink:email:sink-mailpit');
    expect(rows).not.toContain(EMAIL);
  });

  it('passes the Mailpit sink when the test message arrives (happy path unchanged)', async () => {
    const ctx = jobCtx({ config: notifyConfig({ email: 'sink-mailpit' }) });
    const s = sink({ captures: true });
    const r = await probe(ctx, { only: ['sinks'], deps: deps({
      notifySinks: async () => ({ email: s, sms: null, emailId: 'sink-mailpit', smsId: null }),
      fetch: async (_url, init) => { const b = JSON.parse(init.body); s.sent.push({ to: b.To[0].Email, marker: b.Subject }); return { ok: true }; },
    }) });
    expect(named(r, 'sink email sink-mailpit')).toMatchObject({ ok: true, value: { delivery: 'tested' } });
    expect(JSON.stringify(r)).not.toContain(EMAIL);
  });

  it('fails the SMS sink when the webhook POST is refused', async () => {
    const ctx = jobCtx({ config: notifyConfig({ sms: 'sink-sms-webhook' }) });
    const r = await probe(ctx, { only: ['sinks'], deps: deps({
      notifySinks: async () => ({ email: null, sms: sink(), emailId: null, smsId: 'sink-sms-webhook' }),
      fetch: async () => { throw new Error('ECONNREFUSED'); },
    }) });
    const c = named(r, 'sink sms sink-sms-webhook')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toMatch(/member/);
    expect(JSON.stringify(r)).not.toContain(PHONE.slice(1));
  });

  it('passes a sink plugin with no send path, with delivery untested', async () => {
    const ctx = jobCtx({ config: notifyConfig({ email: 'sink-custom' }) });
    let fetched = false;
    const r = await probe(ctx, { only: ['sinks'], deps: deps({
      notifySinks: async () => ({ email: sink(), sms: null, emailId: 'sink-custom', smsId: null }),
      fetch: async () => { fetched = true; return { ok: true }; },
    }) });
    expect(fetched).toBe(false);
    expect(named(r, 'sink email sink-custom')).toMatchObject({ ok: true, value: { delivery: 'untested' } });
    expect(r.failed).toEqual([]);
  });
});

describe('capability probe: repo and sandbox', () => {
  const fixConfig = { fix: { repo: { url: 'https://github.com/example-org/demo', default_branch: 'trunk' }, test_cmd: 'bun test', single_test_cmd: 'bun test {file}' }, code_host: { plugin: 'codehost-fake', options: {} } };
  const host = async () => ({ gitRemote: async () => ({ url: 'https://example.test/demo.git' }) }) as never;

  it('fails when ls-remote returns no heads, naming fix.repo.default_branch', async () => {
    const ctx = jobCtx({ config: fixConfig });
    const calls: string[][] = [];
    const r = await probe(ctx, { only: ['repo'], deps: deps({ codeHostFor: host, git: async (_cwd, args) => { calls.push(args); return { code: 0, out: '' }; } }) });
    expect(calls).toEqual([['ls-remote', '--heads', 'https://example.test/demo.git', 'trunk']]);
    const c = named(r, 'repo')!;
    expect(c).toMatchObject({ ok: false, detail: 'no branch trunk' });
    expect(c.fix).toContain('fix.repo.default_branch');
  });

  it('fails within its time limit when ls-remote hangs', async () => {
    const ctx = jobCtx({ config: fixConfig });
    const r = await probe(ctx, { only: ['repo'], deps: deps({ codeHostFor: host, git: () => new Promise(() => {}), limits: { repo: 40 } }) });
    expect(named(r, 'repo')).toMatchObject({ ok: false, detail: 'repo timed out after 0.04 s' });
  });

  it('only runs exactly the listed checks; sandbox: false skips the sandbox check', async () => {
    const ctx = jobCtx({ config: fixConfig });
    let sandboxes = 0;
    const d = deps({ codeHostFor: host, sandbox: () => { sandboxes++; return { exec: async () => ({ output: 'blocked' }) }; } });
    expect((await probe(ctx, { only: ['browser'], deps: d })).checks.map((c) => c.name)).toEqual(['browser']);
    expect((await probe(ctx, { only: ['repo', 'browser'], deps: d })).checks.map((c) => c.name)).toEqual(['browser', 'repo']);
    const all = await probe(ctx, { sandbox: false, toolList: false, deps: d });
    expect(all.checks.map((c) => c.name)).toEqual(['harness fake', 'browser', 'repo']);
    expect(sandboxes).toBe(0);
    const withSandbox = await probe(ctx, { sandbox: true, only: ['sandbox'], deps: d });
    expect(withSandbox.checks).toMatchObject([{ name: 'sandbox', ok: true }]);
    expect(sandboxes).toBe(1);
  });

  it('fails the sandbox check when a role container reaches a non-allowed host', async () => {
    const ctx = jobCtx();
    const r = await probe(ctx, { sandbox: true, only: ['sandbox'], deps: deps({ sandbox: () => ({ exec: async () => ({ output: '200' }) }) }) });
    expect(named(r, 'sandbox')).toMatchObject({ ok: false, detail: 'a role container reached a non-allowed host' });
  });
});

describe('capability probe: facts', () => {
  it('records exactly one active capability fact per check, pass or fail; a second run supersedes', async () => {
    const ctx = jobCtx({ harness: fakeCli(listing(SCOUT_TOOLS), { ok: false, detail: 'not signed in' }) });
    const facts = new Facts(ctx.db, []);
    const first = await probe(ctx);
    expect(first.checks.map((c) => [c.name, c.ok])).toEqual([['harness fake', false], ['browser', true]]);
    const active = () => facts.list({ kind: 'capability', status: 'active' });
    expect(active().map((f) => f.key).sort()).toEqual(['browser', 'harness:fake']);
    const firstIds = active().map((f) => f.id);
    await probe(ctx);
    expect(active()).toHaveLength(2);
    expect(active().map((f) => f.id)).not.toEqual(expect.arrayContaining(firstIds));
    for (const id of firstIds) expect(facts.get(id)!.status).toBe('superseded');
    expect(facts.list({ kind: 'capability' })).toHaveLength(4);
  });

  it('never stores or prints a loaded secret, even when a check echoes one', async () => {
    const ctx = jobCtx({ config: { fix: { repo: { url: 'https://github.com/example-org/demo' }, test_cmd: 'bun test', single_test_cmd: 'bun test {file}' }, code_host: { plugin: 'codehost-fake', options: {} } },
      harness: fakeCli(listing(SCOUT_TOOLS), { ok: false, detail: `auth failed for ${testEnv.T_PASS}` }) });
    const r = await probe(ctx, { deps: deps({ codeHostFor: async () => { throw new Error(`clone https://x:${testEnv.T_PASS}@example.test failed`); } }) });
    expect(r.failed.map((c) => c.name)).toEqual(['harness fake', 'repo']);
    expect(JSON.stringify(r)).not.toContain(testEnv.T_PASS);
    for (const f of new Facts(ctx.db, []).list({ kind: 'capability' })) {
      expect(() => assertNoSecret([testEnv.T_PASS], `${f.value} ${f.note ?? ''}`)).not.toThrow();
    }
  });
});
