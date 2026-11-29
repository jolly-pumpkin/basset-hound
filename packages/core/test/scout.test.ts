// The scout's core pieces without a browser (design M3 scout; addendum 31): facts lifecycle and
// redaction, notes per role (capped, fact ids recorded on runs), validation of scout output,
// placeholders, refresh triggers, the weekly clock job, auth-recipe's store, and fixConfig's
// fallback to the repo scout's verified commands.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { doneEnvelope, FakeHarness, HarnessRegistry } from '@basset/harness';
import { AuthRecipe, authRecipeOptions } from '@basset/plugins-oss';
import {
  accountRoleOf, defaultRegistry, enqueueDueClockJobs, enqueueScoutRefresh, Facts, fixConfig, importNotes, isPlaceholder, notesFor,
  REFRESH_WANTED, runGuard, runRole, SecretInFactError, substitute, substituteAccount, syncRecipes, validateScout, writeNotes, PROSE_MARKER,
  type CoreContext,
} from '../src/index.ts';
import { testContext, testEnv, tmpDir } from './helpers.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function ctxWith(over: Record<string, unknown> = {}): CoreContext & { cleanup: () => void } {
  const c = testContext(over);
  // T_USER is 'member', the same word as the account role, so only the password counts as a secret here.
  const ctx = { ...c, secrets: [testEnv.T_PASS], mcp: undefined };
  cleanups.push(c.cleanup);
  return ctx;
}

function activeFact(ctx: CoreContext, kind: Parameters<Facts['propose']>[0]['kind'], key: string, value: unknown, role: string | null = 'member') {
  const facts = new Facts(ctx.db, ctx.secrets);
  const f = facts.propose({ kind, accountRole: role, key, value, note: key });
  facts.recordVerification(f.id, true, 'test');
  facts.activate(f.id, 'job:test');
  return f.id;
}

describe('facts', () => {
  it('propose -> active supersedes the old active fact with the same kind, role and key; reject and edit are audited', () => {
    const ctx = ctxWith();
    const facts = new Facts(ctx.db, ctx.secrets);
    const a = facts.propose({ kind: 'readiness', accountRole: 'member', key: 'route:/team:readiness', value: { route: '/team', ready_selector: 'h1', gone_selector: null } });
    expect(a.status).toBe('proposed');
    facts.activate(a.id, 'job:1');
    const b = facts.propose({ kind: 'readiness', accountRole: 'member', key: 'route:/team:readiness', value: { route: '/team', ready_selector: 'main', gone_selector: null } });
    expect(facts.activate(b.id, 'job:2')?.id).toBe(a.id);
    expect(facts.get(a.id)!.status).toBe('superseded');
    expect(facts.activeOne('readiness', 'member', 'route:/team:readiness')!.id).toBe(b.id);
    expect(() => facts.activate(b.id, 'job:3')).toThrow(/not proposed/);
    facts.reject(b.id, 'human:t', 'wrong');
    expect(facts.get(b.id)).toMatchObject({ status: 'rejected', reviewed_by: 'human:t' });
    const actions = ctx.db.repos.audit.list().map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['fact.activated', 'fact.superseded', 'fact.rejected']));
  });

  it('refuses any write holding a loaded secret or a token pattern (facts hold placeholders only)', () => {
    const ctx = ctxWith();
    const facts = new Facts(ctx.db, ctx.secrets);
    expect(() => facts.propose({ kind: 'login_recipe', accountRole: 'member', key: 'login',
      value: { method: 'form', steps: [{ action: 'type', selector: '#password', value: testEnv.T_PASS }] } })).toThrow(SecretInFactError);
    expect(() => facts.propose({ kind: 'quirk', accountRole: null, key: 'q', value: { note: 'x' }, note: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' })).toThrow(SecretInFactError);
    const ok = facts.propose({ kind: 'login_recipe', accountRole: 'member', key: 'login', value: { method: 'form', steps: [{ action: 'type', selector: '#password', value: '{{account.password}}' }] } });
    expect(() => facts.edit(ok.id, 'human:t', { note: `uses ${testEnv.T_PASS}` })).toThrow(SecretInFactError);
    expect(ctx.db.all('SELECT * FROM facts')).toHaveLength(1);
  });
});

describe('notes', () => {
  it('each role gets the kinds the design names, from active facts only, capped at notes_token_cap', () => {
    const ctx = ctxWith({ scout: { notes_token_cap: 60 } });
    activeFact(ctx, 'logged_in_check', 'logged_in', { selector: 'a[href="/logout"]', session_note: null });
    activeFact(ctx, 'quirk', 'quirk:a', { note: 'The activity feed says never synced on staging', route: '/activity' });
    activeFact(ctx, 'notification', 'notify:email', { channel: 'email', to: '{{account.email}}', delay_s: 2 });
    new Facts(ctx.db).propose({ kind: 'quirk', accountRole: 'member', key: 'quirk:unverified', value: { note: 'not checked', route: null } });
    const crawl = notesFor(ctx.db, ctx.config, 'crawl_ui', 'member');
    expect(crawl.text).toContain('a[href="/logout"]');
    expect(crawl.text).not.toContain('not checked');
    expect(crawl.text).not.toContain('{{account.email}}');           // notifications are crawl_notify's
    expect(Math.ceil(crawl.text.length / 4)).toBeLessThanOrEqual(60);
    expect(crawl.factIds).toHaveLength(crawl.text.split('\n').length);
    expect(notesFor(ctx.db, ctx.config, 'classify', 'member').text).toContain('never synced');
    expect(notesFor(ctx.db, ctx.config, 'classify', 'member').text).not.toContain('logout');
    expect(notesFor(ctx.db, ctx.config, 'fix', 'admin').text).toBe('none');
    expect(notesFor(ctx.db, { ...ctx.config, scout: { ...ctx.config.scout, notes_token_cap: 1500 } }, 'crawl_notify', 'member').text).toContain('{{account.email}}');
  });

  it('runRole fills {{notes.environment}} in every role prompt and records the fact ids on the run', async () => {
    const fake = new FakeHarness((spec) => ({ envelope: doneEnvelope(spec, { page_name: 'x', tasks: [], risky_controls: [], looks_real_data: false }) }));
    const ctx = ctxWith();
    const c2 = { ...ctx, harnesses: new HarnessRegistry().register(fake), config: { ...ctx.config, harness: { ...ctx.config.harness, default: 'fake' } } };
    const id = activeFact(ctx, 'readiness', 'route:/team:readiness', { route: '/team', ready_selector: '#team', gone_selector: null });
    const { job } = ctx.queue.enqueue({ kind: 'map.explore', dedupeKey: 'n1', createdBy: 'test', params: { account: 'member' } });
    expect(accountRoleOf(ctx.config, job)).toBe('member');
    const r = await runRole(c2, { role: 'explore', job, signal: new AbortController().signal, slots: { job_json: '{}', url: '/', templated_path: '/', shot_id: 'e1', trimmed_dom: '' } });
    expect(fake.calls[0]!.systemPrompt).toContain('#team');
    expect(ctx.db.repos.runs.get(r.runId)!.fact_ids).toBe(JSON.stringify([id]));
  });

  it('notes files hold no secret values; prose edits are read back; a secret in prose is refused', () => {
    const ctx = ctxWith();
    const { dir, cleanup } = tmpDir(); cleanups.push(cleanup);
    activeFact(ctx, 'login_recipe', 'login', { method: 'form', steps: [{ action: 'type', selector: '#email', value: '{{account.username}}' },
      { action: 'type', selector: '#password', value: '{{account.password}}' }] });
    const files = writeNotes(ctx.db, ctx.config, dir, ctx.secrets!);
    expect(files.map((f) => f.split('/').at(-1))).toEqual(['tools.md', 'login.md', 'interruptions.md', 'notifications.md', 'quirks.md']);
    for (const f of readdirSync(join(dir, '.basset', 'notes'))) {
      const text = readFileSync(join(dir, '.basset', 'notes', f), 'utf8');
      expect(text).toMatch(/^---\ngenerated_at: .+\nreviewed_by: .+\nreviewed_at: .+\n---/);
      expect(text).not.toContain(testEnv.T_PASS);
    }
    const login = join(dir, '.basset', 'notes', 'login.md');
    expect(readFileSync(login, 'utf8')).toContain('{{account.password}}');
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    writeFileSync(login, readFileSync(login, 'utf8').replace(PROSE_MARKER, `${PROSE_MARKER}\nSSO is only on staging.`));
    expect(importNotes(ctx.db, ctx.config, dir, ctx.secrets!, 'human:t')).toEqual(['login']);
    writeNotes(ctx.db, ctx.config, dir, ctx.secrets!);
    expect(readFileSync(login, 'utf8')).toContain('SSO is only on staging.');
    writeFileSync(login, readFileSync(login, 'utf8') + `\npassword is ${testEnv.T_PASS}`);
    expect(() => importNotes(ctx.db, ctx.config, dir, ctx.secrets!, 'human:t')).toThrow(SecretInFactError);
  });
});

describe('validating scout output', () => {
  const base = { login_recipe: null, logged_in_check: null, interruptions: [], readiness: [], notifications: [], quirks: [], changed_since_known: [] };
  const o = { role: 'member', runEvidence: new Set(['e1', 'e2']), allowedHosts: ['localhost:3100'], baseUrl: 'http://localhost:3100' };

  it('accepts placeholders and allowed paths, rejects literal values, off-host paths and facts without own evidence', () => {
    const good = validateScout({ ...base,
      login_recipe: { method: 'form', evidence_ids: ['e1'], steps: [{ action: 'goto', selector: null, value: '/login' },
        { action: 'type', selector: '#email', value: '{{account.username}}' }, { action: 'click', selector: 'button', value: null }] },
      logged_in_check: { selector: 'a[href="/logout"]', session_note: null, evidence_ids: ['e2'] },
      readiness: [{ route: '/team', ready_selector: '#team', gone_selector: null, evidence_ids: ['e1'] }],
      notifications: [{ channel: 'email', to: '{{account.email}}', delay_s: 3, evidence_ids: ['e1'] }],
      quirks: [{ note: 'Seeded data', route: null, evidence_ids: ['e2'] }],
    }, o);
    expect(good.rejected).toEqual([]);
    expect(good.proposals.map((p) => p.kind)).toEqual(['login_recipe', 'logged_in_check', 'readiness', 'notification', 'quirk']);

    const bad = validateScout({ ...base,
      login_recipe: { method: 'form', evidence_ids: ['e1'], steps: [{ action: 'type', selector: '#password', value: 'hunter2' }] },
      logged_in_check: { selector: '#me', session_note: null, evidence_ids: ['nope'] },
      readiness: [{ route: 'https://elsewhere.test/x', ready_selector: 'h1', gone_selector: null, evidence_ids: ['e1'] },
        { route: '/a', ready_selector: null, gone_selector: null, evidence_ids: ['e1'] }],
      notifications: [{ channel: 'email', to: 'someone@real.example', delay_s: 1, evidence_ids: ['e1'] }],
      quirks: [{ note: 'no proof', route: null, evidence_ids: [] }],
    }, o);
    expect(bad.proposals).toEqual([]);
    expect(bad.rejected.map((r) => r.what)).toEqual(['login_recipe', 'logged_in_check', 'readiness https://elsewhere.test/x', 'readiness /a', 'notification email', 'quirk 1']);
  });
});

describe('placeholders', () => {
  const account = { id: 'member', role: 'member', username: 'm@sink.test', password: 'pw-123456', email: 'm@sink.test' };
  it('substitutes account values; sink values need a message; totp and unknown placeholders are refused', async () => {
    expect(isPlaceholder('{{account.password}}')).toBe(true);
    expect(isPlaceholder('pw')).toBe(false);
    const d = { account, sinks: null, since: new Date(), allowedHosts: ['localhost:3100'] };
    expect(await substitute('{{account.password}}', d)).toBe('pw-123456');
    await expect(substitute('{{sink.latest_link}}', d)).rejects.toThrow(/no message/);
    await expect(substitute('{{totp}}', d)).rejects.toThrow(/TOTP/);
    await expect(substitute('{{account.secret}}', d)).rejects.toThrow(/unknown/);
    expect(substituteAccount('{{account.username}}', account)).toBe('m@sink.test');
    expect(() => substituteAccount('{{sink.latest_code}}', account)).toThrow();
  });
});

describe('scout.refresh triggers and schedule', () => {
  it('guard queues scout.refresh:<role> after 3 auth failures in 24 h, a failed recipe replay, or a harness change; once per burst', async () => {
    const ctx = ctxWith();
    const auth = (code: string) => {
      const { job } = ctx.queue.enqueue({ kind: 'crawl.ui', dedupeKey: `c:${Math.random()}`, createdBy: 't', params: { account: 'member' } });
      const run = ctx.db.repos.runs.start({ jobId: job.id, role: 'crawl_ui' });
      ctx.db.repos.runs.finish(run, { outcome: 'refused', refusal_code: code });
    };
    auth('AUTH_WALL'); auth('SESSION_LOST');
    expect(enqueueScoutRefresh(ctx)).toEqual([]);
    auth('AUTH_WALL');
    expect(runGuard(ctx).refresh).toEqual(['member']);
    expect(ctx.db.repos.jobs.list({ kind: 'scout.refresh' })[0]).toMatchObject({ subject: 'member', dedupe_key: 'scout.refresh:member' });
    expect(enqueueScoutRefresh(ctx)).toEqual([]);                           // same burst: counted once
    ctx.db.run("UPDATE jobs SET state = 'done' WHERE kind = 'scout.refresh'");
    await new Promise((r) => setTimeout(r, 5));                               // a later failure
    ctx.db.repos.audit.insert({ actor: 'job:x', action: 'auth.recipe_failed', subject: 'member' });
    expect(enqueueScoutRefresh(ctx)).toEqual(['member']);
    ctx.db.run("UPDATE jobs SET state = 'done' WHERE kind = 'scout.refresh'");
    ctx.db.repos.settings.set(REFRESH_WANTED, { reason: 'harness claude-code changed', at: new Date(Date.now() + 1000).toISOString() });
    expect(enqueueScoutRefresh(ctx)).toEqual(['member']);
    expect(ctx.db.repos.settings.get(REFRESH_WANTED)).toBeNull();
  });

  it('the weekly refresh enqueues one job per account role on scout.refresh_cron, and none when the scout is off', () => {
    const ctx = ctxWith({ target: { base_url: 'http://localhost:3100', allowed_hosts: ['localhost:3100'],
      accounts: [{ id: 'a', role: 'member', username: '${T_USER}', password: '${T_PASS}' }, { id: 'b', role: 'admin', username: '${T_USER}', password: '${T_PASS}' }] } });
    const reg = defaultRegistry();
    enqueueDueClockJobs(ctx, reg, new Date('2026-11-29T00:00:00Z'));          // first sight: no backlog
    enqueueDueClockJobs(ctx, reg, new Date('2026-11-30T05:30:00Z'));          // Monday 05:00 UTC passed
    expect(ctx.db.repos.jobs.list({ kind: 'scout.refresh' }).map((j) => j.subject).sort()).toEqual(['admin', 'member']);
    const off = ctxWith({ scout: { enabled: false } });
    enqueueDueClockJobs(off, reg, new Date('2026-11-29T00:00:00Z'));
    enqueueDueClockJobs(off, reg, new Date('2026-11-30T05:30:00Z'));
    expect(off.db.repos.jobs.list({ kind: 'scout.refresh' })).toEqual([]);
  });
});

describe('auth-recipe', () => {
  it('the core syncs active recipes into the plugin store; target.auth null means auth-recipe', async () => {
    const ctx = ctxWith({ target: { base_url: 'http://localhost:3100', allowed_hosts: ['localhost:3100'],
      accounts: [{ id: 'member', role: 'member', username: '${T_USER}', password: '${T_PASS}' }] } });
    expect(ctx.config.target.auth).toBeNull();
    expect(syncRecipes(ctx.db, ctx.config)).toEqual([]);
    activeFact(ctx, 'login_recipe', 'login', { method: 'form', steps: [{ action: 'goto', selector: null, value: '/login' }] });
    activeFact(ctx, 'logged_in_check', 'logged_in', { selector: '#me', session_note: null });
    expect(syncRecipes(ctx.db, ctx.config)).toEqual(['member']);
    const kv = { get: async (k: string) => ctx.db.repos.settings.get<string>(`plugin:auth-recipe:${k}`), set: async () => {}, delete: async () => {} };
    const plugin = new AuthRecipe(authRecipeOptions.parse({}), { kv, fetch, deployment: 't', baseDir: '.', logger: console as never });
    const visible = new Map<string, boolean>([['#me', true]]);
    const page = { url: () => 'http://x/', locator: (s: string) => ({ first: () => ({ isVisible: async () => visible.get(s) ?? false }) }) };
    expect(await plugin.isLoggedIn(page as never)).toBe(true);
    const ctx2 = { newPage: async () => ({ ...page, goto: async () => {}, close: async () => {}, waitForLoadState: async () => {},
      locator: (s: string) => ({ first: () => ({ isVisible: async () => visible.get(s) ?? false, waitFor: async () => {} }) }) }) };
    await plugin.login(ctx2 as never, { id: 'member', role: 'member', username: 'u', password: 'p' });
    await expect(plugin.login(ctx2 as never, { id: 'x', role: 'admin', username: 'u', password: 'p' })).rejects.toThrow(/basset scout --role admin/);
  });
});

describe('repo scout fallback', () => {
  it('config commands win; with repo_scout on, null ones come from active repo_setup facts', () => {
    const fix = { repo: { url: 'https://github.com/example-org/demo', workdir_setup: null } };
    const ctx = ctxWith({ scout: { repo_scout: true }, fix: { ...fix, test_cmd: 'bun test' } });
    expect(() => fixConfig(ctx.config, ctx.db)).toThrow(/single_test_cmd/);
    activeFact(ctx, 'repo_setup', 'repo:single_test', { cmd: 'bun test {file}', sample_file: 'a.test.ts' }, null);
    activeFact(ctx, 'repo_setup', 'repo:install', { cmd: 'bun install' }, null);
    activeFact(ctx, 'repo_setup', 'repo:test', { cmd: 'bun run all' }, null);
    expect(fixConfig(ctx.config, ctx.db)).toMatchObject({ test_cmd: 'bun test', single_test_cmd: 'bun test {file}', repo: { workdir_setup: 'bun install' } });
    expect(existsSync).toBeDefined();
  });

  it('without repo_scout, the config must set the test commands', () => {
    expect(() => testContext({ fix: { repo: { url: 'https://github.com/example-org/demo' } } })).toThrow(/test_cmd is required/);
  });
});
