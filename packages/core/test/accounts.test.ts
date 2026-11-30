// target.account_creation (design addendum 49) without a browser: config checks, the placeholders,
// waitUntil's cap and reload cadence on a test clock, capture into the 0600 secret store, the
// validator, the caps, the pool, retire refusals and the refresh trigger.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScoutAccountResult } from '@basset/prompts';
import {
  accountCreationIssues, accountFor, accountRefreshTriggers, accountSecretPath, assertCanCreate, configWarnings, ConfigError, createAccount,
  createContext, createLogger, createRedactor, emailOnSink, enqueueScoutRefresh, Facts, FrozenClock, generateNewValues, generatePassword,
  maskPasswordInputs, parseConfig, ProvisionedAccounts, readAccountSecret, retireAccount, runRecipeSteps, SecretInFactError, substitute,
  takeFreshAccount, validateAccountScout, validateScout, waitUntil, writeAccountSecret, type BrowserJob, type CoreContext, type JobContext,
} from '../src/index.ts';
import { minimalRaw, silentLog, testEnv, tmpDir } from './helpers.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const T0 = '2026-11-30T12:00:00Z';

function rawWith(ac: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const raw = minimalRaw();
  return {
    ...raw,
    target: {
      ...raw.target,
      session: { reuse: true },
      accounts: [...raw.target.accounts, { id: 'admin', role: 'admin', username: 'admin', password: '${T_PASS}' }],
      account_creation: { enabled: true, creator_role: 'admin', roles: ['member'], ...ac },
    },
    notifications: { sink_allowlist: { email_domains: ['sink.test'] } },
    ...extra,
  };
}

function ctxWith(ac: Record<string, unknown> = {}, o: { clock?: boolean } = {}): JobContext & { dir: string; clock: FrozenClock } {
  const { dir, cleanup } = tmpDir();
  const config = parseConfig({ ...rawWith(ac), db: join(dir, 'basset.db') }, testEnv).config;
  const clock = o.clock === false ? undefined : new FrozenClock(T0);
  const ctx = createContext(config, { log: silentLog(), baseDir: dir, ...(clock ? { clock } : {}) });
  cleanups.push(() => { ctx.db.close(); cleanup(); });
  const { job } = ctx.queue.enqueue({ kind: 'accounts.create', subject: 'member', dedupeKey: `t:${Math.random()}`, createdBy: 'test' });
  return { ...ctx, job, params: {}, actor: `job:${job.id}`, signal: new AbortController().signal, dir, clock: ctx.clock as FrozenClock };
}

const audits = (ctx: CoreContext, action: string) => ctx.db.repos.audit.list({ limit: 500 }).filter((a) => a.action === action);

/** Every text cell of every table, to prove a value was stored nowhere. */
function dbDump(ctx: CoreContext): string {
  const tables = ctx.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
  return tables.map((t) => JSON.stringify(ctx.db.all(`SELECT * FROM "${t}"`))).join('\n');
}

describe('target.account_creation config', () => {
  it('is off by default and changes nothing', () => {
    const c = parseConfig(minimalRaw(), testEnv).config;
    expect(c.target.account_creation.enabled).toBe(false);
    expect(c.target.account_creation.credentials).toBe('app');
    expect(accountCreationIssues(c)).toEqual([]);
    expect(configWarnings(c)).toEqual([]);
  });

  it('refuses an unknown creator_role with a fix-it line', () => {
    expect(() => parseConfig(rawWith({ creator_role: 'support' }), testEnv)).toThrow(ConfigError);
    try { parseConfig(rawWith({ creator_role: 'support' }), testEnv); } catch (e) {
      expect((e as ConfigError).issues.join('\n')).toMatch(/creator_role 'support' is not the role of any target.accounts entry/);
    }
    expect(parseConfig(rawWith({ creator_role: null }), testEnv).config.target.account_creation.creator_role).toBeNull();
  });

  it('with credentials: basset, refuses an email_template outside the sink allowlist', () => {
    const bad = rawWith({ credentials: 'basset', email_template: 'basset+{{rand}}@gmail.com' });
    expect(() => parseConfig(bad, testEnv)).toThrow(ConfigError);
    expect(() => parseConfig(rawWith({ credentials: 'basset' }), testEnv)).toThrow(ConfigError);    // template required
    const ok = parseConfig(rawWith({ credentials: 'basset', email_template: 'basset+{{rand}}@sink.test' }), testEnv).config;
    expect(ok.target.account_creation.email_template).toBe('basset+{{rand}}@sink.test');
  });

  it('warns when the creator logs in every time (session reuse off)', () => {
    const raw = rawWith();
    const c = parseConfig({ ...raw, target: { ...raw.target, session: { reuse: false } } }, testEnv).config;
    expect(configWarnings(c).join()).toMatch(/every account creation logs the creator in again/);
  });
});

describe('{{new.*}} values', () => {
  it('generates a strong password, a sink email and a label, and masks the secrets everywhere', () => {
    const ctx = ctxWith({ credentials: 'basset', email_template: 'basset+{{rand}}@sink.test' });
    for (let i = 0; i < 50; i++) {
      const p = generatePassword();
      expect(p.length).toBeGreaterThanOrEqual(24);
      expect(p).toMatch(/[A-Z]/); expect(p).toMatch(/[a-z]/); expect(p).toMatch(/[0-9]/); expect(p).toMatch(/[^A-Za-z0-9]/);
    }
    const v = generateNewValues(ctx.config);
    expect(v.email).toMatch(/^basset\+[0-9a-f]{8}@sink\.test$/);
    expect(v.username).toBe(v.email);
    expect(v.label).toMatch(/^basset-[0-9a-f]{6}$/);
    expect(v.display_name).toMatch(/^Basset Test [0-9a-f]{4}$/);
    // Redacted from evidence, DOM and logs by every redactor, including ones made before the value existed.
    const r = createRedactor([]);
    expect(r(`typed ${v.password} and ${v.email}`)).not.toContain(v.password!);
    expect(r(`typed ${v.password} and ${v.email}`)).not.toContain(v.email!);
    expect(r(v.label)).toBe(v.label);                      // the label is not secret
    // ...and refused by Facts.
    const facts = new Facts(ctx.db, []);
    expect(() => facts.propose({ kind: 'quirk', accountRole: 'member', key: 'q', value: { note: v.password } })).toThrow(SecretInFactError);
  });

  it('substitutes {{new.*}} only while creating, and only values the mode has', async () => {
    const ctx = ctxWith();
    const v = generateNewValues(ctx.config);            // credentials: app: only label and display name
    const account = accountFor(ctx, 'member');
    const d = { account, since: new Date(), allowedHosts: ['localhost:3100'] };
    expect(await substitute('{{new.label}}', { ...d, newAccount: v })).toBe(v.label);
    await expect(substitute('{{new.label}}', d)).rejects.toThrow(/only be used while creating/);
    await expect(substitute('{{new.password}}', { ...d, newAccount: v })).rejects.toThrow(/capture it instead/);
    await expect(substitute('{{target.username}}', d)).rejects.toThrow(/only be used while retiring/);
  });
});

describe('waitUntil (wait_until steps and browser.wait_until)', () => {
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };

  it('gives up at the timeout', async () => {
    const c = clock();
    const r = await waitUntil({ visible: async () => false, reload: async () => {}, timeoutMs: 600_000, ...c });
    expect(r.appeared).toBe(false);
    expect(r.waitedMs).toBe(600_000);
  });

  it('reloads every reload_every_s and returns when the selector appears', async () => {
    const c = clock();
    const reloads: number[] = [];
    let shown = false;
    const r = await waitUntil({
      visible: async () => shown, reload: async () => { reloads.push(c.now()); if (reloads.length === 3) shown = true; },
      timeoutMs: 600_000, reloadEveryMs: 10_000, ...c,
    });
    expect(r.appeared).toBe(true);
    expect(reloads).toEqual([10_000, 20_000, 30_000]);
    expect(r.reloads).toBe(3);
  });
});

/** A BrowserJob stand-in: a page whose elements have scripted text, and a session that records actions. */
function fakeBrowserJob(texts: Record<string, string>, visible: (sel: string) => boolean = () => true) {
  const actions: string[] = [];
  const loc = (sel: string) => ({
    first: () => loc(sel),
    waitFor: async () => { if (!visible(sel)) throw new Error(`timeout waiting for ${sel}`); },
    isVisible: async () => visible(sel),
    evaluate: async () => false,
    inputValue: async () => texts[sel] ?? '',
    innerText: async () => texts[sel] ?? '',
  });
  const bj = {
    job: { page: { locator: loc, reload: async () => {} } },
    session: {
      navigate: async (p: string) => { actions.push(`goto ${p}`); },
      click: async (s: string) => { actions.push(`click ${s}`); },
      type: async (s: string, _real: string, o: { record?: string }) => { actions.push(`type ${s} ${o.record}`); },
    },
  } as unknown as BrowserJob;
  return { bj, actions };
}

describe('capture', () => {
  it('reads values for the secret file only; they reach no result, log, audit row, fact or table', async () => {
    const ctx = ctxWith();
    const password = 'Gen-zz9Q7cXk2P!';
    const username = 'gen-4b1d2e@generated.test';
    const v = generateNewValues(ctx.config);
    const rowSel = `tr:has-text("${v.label}")`;
    const { bj, actions } = fakeBrowserJob({ [`${rowSel} td.username`]: username, [`${rowSel} td.password .pw`]: password });
    let recorded = 0;
    const out = await runRecipeSteps([
      { action: 'goto', selector: null, value: '/servicing/admin' },
      { action: 'click', selector: '#open-generator', value: null },
      { action: 'type', selector: '#gen-note', value: '{{new.label}}' },
      { action: 'click', selector: '#gen-submit', value: null },
      { action: 'click', selector: 'tr:has-text("{{new.label}}") button.show', value: null },
      { action: 'capture', selector: 'tr:has-text("{{new.label}}") td.username', value: 'username' },
      { action: 'capture', selector: 'tr:has-text("{{new.label}}") td.password .pw', value: 'password' },
    ], { ctx, bj, values: v, sinkAccount: { id: 'x', role: 'member', username: 'x', password: '' }, sinks: null, since: new Date(),
      onBeforeSubmit: () => { recorded++; } });
    expect(out.captured).toEqual({ username, password });
    expect(recorded).toBe(1);
    expect(actions).toContain(`type #gen-note {{new.label}}`);             // the step records the placeholder
    expect(actions.indexOf('click #gen-submit')).toBeGreaterThan(actions.indexOf('type #gen-note {{new.label}}'));
    // Masked from the moment it was read: logs made before it existed redact it too.
    let logged = '';
    const log = createLogger({ destination: new Writable({ write(c, _e, cb) { logged += String(c); cb(); } }) as never });
    log.info({ detail: `captured ${password}` }, 'x');
    expect(logged).not.toContain(password);
    const facts = new Facts(ctx.db, []);
    expect(() => facts.propose({ kind: 'quirk', accountRole: 'member', key: 'q', value: { note: password } })).toThrow(SecretInFactError);
    // Into the 0600 secret file, nowhere else.
    const store = new ProvisionedAccounts(ctx.db);
    const row = store.insert({ role: 'member', label: v.label, status: 'live', jobId: ctx.job.id, username, notify: emailOnSink(ctx.config, username), at: ctx.clock.now() });
    writeAccountSecret(ctx, row.id, { username, password });
    const path = accountSecretPath(ctx, row.id);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700);
    expect(readFileSync(path, 'utf8')).toContain(password);
    expect(readAccountSecret(ctx, row.id)?.password).toBe(password);
    expect(dbDump(ctx)).not.toContain(password);
    expect(JSON.stringify(ctx.db.repos.audit.list({ limit: 500 }))).not.toContain(password);
    // A captured email off the sink allowlist never gets mail from Basset.
    expect(store.get(row.id)?.notify).toBe(0);
    expect(emailOnSink(ctx.config, 'someone@sink.test')).toBe(true);
    // Provisioned accounts resolve as TestAccounts; configured ones keep working.
    expect(accountFor(ctx, row.id)).toMatchObject({ id: row.id, role: 'member', username, password });
    expect(accountFor(ctx, 'member').username).toBe(testEnv.T_USER);
  });

  it('fails the replay when a capture is empty, and wait_until fails cleanly at its cap', async () => {
    const ctx = ctxWith({ populate_timeout_s: 1 });
    const v = generateNewValues(ctx.config);
    const { bj } = fakeBrowserJob({}, (s) => !s.includes('data-status'));
    const deps = { ctx, bj, values: v, sinkAccount: { id: 'x', role: 'member', username: 'x', password: '' }, sinks: null, since: new Date() };
    const out = await runRecipeSteps([{ action: 'capture', selector: 'td.password', value: 'password' }], deps);
    expect(out.captured.password).toBeUndefined();
    await expect(runRecipeSteps([{ action: 'wait_until', selector: 'tr[data-status="ready"]:has-text("{{new.label}}")', value: null }],
      { ...deps, sleep: async () => { await new Promise((r) => setTimeout(r, 5)); } })).rejects.toThrow(/did not appear within populate_timeout_s \(1 s\)/);
  });
});

describe('the scout pass account and the pool', () => {
  it('stores the scout-pass account exposed and never hands it out', async () => {
    const ctx = ctxWith({ pool: { member: 0 } });
    const store = new ProvisionedAccounts(ctx.db);
    const exposed = store.insert({ role: 'member', label: 'basset-aaaaaa', status: 'exposed', jobId: ctx.job.id, at: ctx.clock.now() });
    writeAccountSecret(ctx, exposed.id, { username: 'u@generated.test', password: 'Seen-by-agent-1!' });
    expect(store.pooled('member')).toEqual([]);
    expect(store.take('member', ctx.clock.now())).toBeUndefined();
    // With pool 0 a fresh account is created inline instead, which needs an active recipe.
    await expect(takeFreshAccount(ctx, 'member')).rejects.toThrow(/no verified account creation recipe/);
    expect(store.get(exposed.id)?.last_used_at).toBeNull();
  });
});

describe('validateAccountScout', () => {
  const ev = new Set(['e1', 'e2']);
  const base = { role: 'member', runEvidence: ev, allowedHosts: ['localhost:3100'], baseUrl: 'http://localhost:3100' };
  const appRecipe = (steps: ScoutAccountResult['create_recipe'] extends infer R ? R extends { steps: infer S } ? S : never : never, over: Record<string, unknown> = {}): ScoutAccountResult => ({
    create_recipe: { steps, created_check: 'tr[data-status="ready"]:has-text("{{new.label}}")', label_field_found: true, label_note: null, evidence_ids: ['e1'], ...over },
    retire_recipe: null, retire_note: 'none', changed_since_known: [],
  });
  const good = [
    { action: 'goto' as const, selector: null, value: '/servicing/admin' },
    { action: 'click' as const, selector: '#open-generator', value: null },
    { action: 'type' as const, selector: '#gen-note', value: '{{new.label}}' },
    { action: 'click' as const, selector: '#gen-submit', value: null },
    { action: 'wait_until' as const, selector: 'tr[data-status="ready"]:has-text("{{new.label}}")', value: '{"reload_every_s": 10}' },
    { action: 'capture' as const, selector: 'tr:has-text("{{new.label}}") td.username', value: 'username' },
    { action: 'capture' as const, selector: 'tr:has-text("{{new.label}}") td.password .pw', value: 'password' },
  ];

  it('accepts a correct credentials: app recipe', () => {
    const v = validateAccountScout(appRecipe(good), { ...base, credentials: 'app' });
    expect(v.rejected).toEqual([]);
    expect(v.proposals.map((p) => [p.kind, p.key])).toEqual([['account_recipe', 'create:member']]);
  });

  it('rejects a literal value, an off-host goto, missing evidence, account placeholders and bad captures', () => {
    const reason = (r: ScoutAccountResult, credentials: 'app' | 'basset' = 'app') => validateAccountScout(r, { ...base, credentials }).rejected[0]?.reason ?? '';
    expect(reason(appRecipe([...good, { action: 'type', selector: '#email', value: 'real@person.com' }]))).toMatch(/not a placeholder/);
    expect(reason(appRecipe([{ action: 'goto', selector: null, value: 'https://evil.example/admin' }, ...good.slice(1)]))).toMatch(/not a path on an allowed host/);
    expect(reason(appRecipe(good, { evidence_ids: [] }))).toMatch(/cites no evidence/);
    expect(reason(appRecipe(good, { evidence_ids: ['e9'] }))).toMatch(/did not produce/);
    expect(reason(appRecipe([...good, { action: 'type', selector: '#pw', value: '{{account.password}}' }]))).toMatch(/creator is already signed in/);
    expect(reason(appRecipe(good.filter((s) => s.value !== 'password')))).toMatch(/must capture username and password/);
    expect(reason(appRecipe([...good, { action: 'capture', selector: 'td.secret', value: 'token' }]))).toMatch(/capture value must be one of/);
    expect(reason(appRecipe([...good, { action: 'capture', selector: 'role=cell[name="pw"]', value: 'password' }]))).toMatch(/must be CSS/);
    expect(reason(appRecipe([...good, { action: 'capture', selector: 'tr:has-text("{{new.password}}")', value: 'email' }]))).toMatch(/may hold only/);
    expect(reason(appRecipe([...good, { action: 'type', selector: '#pw', value: '{{new.password}}' }]))).toMatch(/must not type/);
    expect(reason(appRecipe(good.filter((s) => s.action !== 'type')))).toMatch(/must type \{\{new.label\}\}/);
    expect(reason(appRecipe(good.filter((s) => s.action !== 'type'), { label_field_found: false, label_note: 'newest row after the job started' }))).toBe('');
  });

  it('with credentials: basset, needs {{new.email}} or {{new.username}}', () => {
    const basset = [good[0]!, good[1]!, good[2]!, { action: 'type' as const, selector: '#gen-password', value: '{{new.password}}' }, good[3]!, good[4]!];
    const r = validateAccountScout(appRecipe(basset), { ...base, credentials: 'basset' });
    expect(r.rejected[0]?.reason).toMatch(/must type \{\{new.email\}\} or \{\{new.username\}\}/);
    const ok = validateAccountScout(appRecipe([...basset.slice(0, 3), { action: 'type', selector: '#gen-username', value: '{{new.username}}' }, ...basset.slice(3)]),
      { ...base, credentials: 'basset' });
    expect(ok.rejected).toEqual([]);
  });

  it('a retire recipe must target the account and use no {{new.*}}', () => {
    const r = (steps: { action: 'goto' | 'click'; selector: string | null; value: string | null }[]) => validateAccountScout({
      create_recipe: null, retire_note: null, changed_since_known: [],
      retire_recipe: { steps, gone_check: null, evidence_ids: ['e2'] },
    }, { ...base, credentials: 'app' });
    expect(r([{ action: 'click', selector: 'tr:first-child button.deactivate', value: null }]).rejected[0]?.reason).toMatch(/must find the account/);
    const ok = r([{ action: 'goto', selector: null, value: '/servicing/admin' }, { action: 'click', selector: 'tr:has-text("{{target.label}}") button.deactivate', value: null }]);
    expect(ok.rejected).toEqual([]);
    expect(ok.proposals[0]).toMatchObject({ kind: 'retire_recipe', key: 'retire:member' });
  });

  it('a login recipe cannot use wait_until, capture or {{new.*}}', () => {
    const login = (steps: { action: 'goto' | 'type' | 'capture'; selector: string | null; value: string | null }[]) => validateScout({
      login_recipe: { method: 'form', steps, evidence_ids: ['e1'] }, logged_in_check: null, interruptions: [], readiness: [], notifications: [], quirks: [], changed_since_known: [],
    }, { role: 'member', runEvidence: ev, allowedHosts: ['localhost:3100'], baseUrl: 'http://localhost:3100' }).rejected[0]?.reason;
    expect(login([{ action: 'capture', selector: 'td', value: 'password' }])).toMatch(/account creation recipes only/);
    expect(login([{ action: 'type', selector: '#e', value: '{{new.email}}' }])).toMatch(/account creation placeholders/);
  });
});

describe('caps', () => {
  it('refuses the third creation over max_live: 2, and anything over max_per_day', async () => {
    const ctx = ctxWith({ max_live: 2, max_per_day: 3 });
    const store = new ProvisionedAccounts(ctx.db);
    store.insert({ role: 'member', label: 'basset-000001', status: 'live', at: ctx.clock.now() });
    store.insert({ role: 'member', label: 'basset-000002', status: 'orphaned', at: ctx.clock.now() });     // still alive in the app
    await expect(createAccount(ctx, 'member')).rejects.toThrow(/2 Basset-created accounts are alive and max_live is 2/);
    expect(audits(ctx, 'account.create_failed')).toHaveLength(1);
    const daily = ctxWith({ max_live: 10, max_per_day: 2 });
    const s2 = new ProvisionedAccounts(daily.db);
    for (const n of [1, 2]) s2.update(s2.insert({ role: 'member', label: `basset-00000${n}`, status: 'live', at: daily.clock.now() }).id, { status: 'retired' });
    expect(() => assertCanCreate(daily, 'member')).toThrow(/2 accounts were created in the last 24 h and max_per_day is 2/);
    daily.clock.advance(25 * 3600_000);
    expect(() => assertCanCreate(daily, 'member')).not.toThrow();
    // The scout pass gets at most two per role per run.
    const scout = ctxWith({ max_live: 10, max_per_day: 10 });
    const s3 = new ProvisionedAccounts(scout.db);
    s3.insert({ role: 'member', label: 'basset-000003', status: 'exposed', jobId: scout.job.id, at: scout.clock.now() });
    expect(() => assertCanCreate(scout, 'member', { scoutPass: true, jobId: scout.job.id })).not.toThrow();
    s3.insert({ role: 'member', label: 'basset-000004', status: 'live', jobId: scout.job.id, at: scout.clock.now() });
    expect(() => assertCanCreate(scout, 'member', { scoutPass: true, jobId: scout.job.id })).toThrow(/at most 2 member accounts per run/);
  });

  it('refuses everything while a REAL_DATA refusal has paused creation', () => {
    const ctx = ctxWith();
    ctx.db.repos.settings.set('accounts.paused', { reason: 'REAL_DATA', at: T0 });
    expect(() => assertCanCreate(ctx, 'member')).toThrow(/basset accounts resume/);
  });
});

describe('retire', () => {
  it('refuses a configured account and an unknown id', async () => {
    const ctx = ctxWith();
    await expect(retireAccount(ctx, 'admin')).rejects.toThrow(/configured account/);
    await expect(retireAccount(ctx, 'acct_nope')).rejects.toThrow(/no account acct_nope/);
  });

  it('without an approved retire recipe, marks the account orphaned (no browser) and says how to clean up', async () => {
    const ctx = ctxWith();
    const store = new ProvisionedAccounts(ctx.db);
    const row = store.insert({ role: 'member', label: 'basset-abcdef', status: 'live', at: ctx.clock.now() });
    const facts = new Facts(ctx.db);
    facts.propose({ kind: 'retire_recipe', accountRole: 'member', key: 'retire:member', value: { steps: [], gone_check: null } });   // proposed only
    const r = await retireAccount(ctx, row.id);
    expect(r.status).toBe('orphaned');
    expect(r.detail).toMatch(/remove it by hand \(label basset-abcdef\)/);
    expect(store.get(row.id)?.status).toBe('orphaned');
  });
});

describe('maskPasswordInputs', () => {
  it('drops value attributes from password inputs only', () => {
    expect(maskPasswordInputs('<input type="password" value="hunter22"><input id="n" value="note">'))
      .toBe('<input type="password"><input id="n" value="note">');
    expect(maskPasswordInputs("<input value='x1y2z3' type=password>")).toBe('<input type=password>');
  });
});

describe('refresh', () => {
  it('two account.create_failed events for a role queue one account-only scout.refresh', () => {
    const ctx = ctxWith({}, { clock: false });
    for (let i = 0; i < 2; i++) ctx.db.repos.audit.insert({ actor: 'test', action: 'account.create_failed', subject: 'member', detail: {} });
    expect(accountRefreshTriggers(ctx)).toEqual([{ role: 'member', reason: 'account creation failed 2 times', accounts: true }]);
    expect(enqueueScoutRefresh(ctx)).toEqual(['accounts:member']);
    const jobs = ctx.db.repos.jobs.list({ kind: 'scout.refresh' });
    expect(jobs).toHaveLength(1);
    expect(JSON.parse(jobs[0]!.params)).toMatchObject({ accounts: true });
    expect(enqueueScoutRefresh(ctx)).toEqual([]);                      // once
    expect(ctx.db.repos.jobs.list({ kind: 'scout.refresh' })).toHaveLength(1);
  });

  it('never fires with account creation off', () => {
    const { dir, cleanup } = tmpDir();
    const ctx = createContext(parseConfig({ ...minimalRaw(), db: join(dir, 'basset.db') }, testEnv).config, { log: silentLog() });
    cleanups.push(() => { ctx.db.close(); cleanup(); });
    for (let i = 0; i < 3; i++) ctx.db.repos.audit.insert({ actor: 'test', action: 'account.create_failed', subject: 'member', detail: {} });
    expect(accountRefreshTriggers(ctx)).toEqual([]);
  });
});
