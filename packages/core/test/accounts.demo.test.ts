// Learned account creation against fixtures/demo-app's test account generator (runs when
// BASSET_DEMO_URL is set and the app runs with DEMO_TEST_ENDPOINTS=1 DEMO_ADMIN_USERS=1; the CI
// `browser` job). A scripted account scout drives Basset's real MCP browser tools to learn the
// owner's flow: Servicing admin -> Test account generator -> modal -> wait for the async row ->
// Show -> capture. Code then verifies the recipe and replays it with no model.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { doneEnvelope, HarnessRegistry } from '@basset/harness';
import type { HarnessAdapter, HarnessResult, JobSpec } from '@basset/plugin-api';
import {
  accountSecretPath, createAccount, createContext, Facts, openBrowserJob, parseConfig, ProvisionedAccounts, retireAccount, runAccountScout,
  type CoreContext, type JobContext,
} from '../src/index.ts';
import { silentLog } from './helpers.ts';

const DEMO = process.env.BASSET_DEMO_URL ?? '';
const ADMIN_PASSWORD = 'demo-admin';
const api = (path: string, init?: RequestInit) => fetch(new URL(path, DEMO), init);
const generator = (body: Record<string, unknown>) => api('/api/test/generator', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

interface ScriptOptions {
  credentials?: 'app' | 'basset';
  /** Page path (the reload-only variant adds ?variant=reload). */
  start?: string;
  reloadEveryS?: number | null;
  createdCheck?: string;
}

/** The account scout stand-in: creates one account through the MCP tools with placeholders only, and reports the recipe. */
function scriptedAccountScout(o: ScriptOptions = {}): HarnessAdapter & { runs: number; doms: string[] } {
  const self = {
    name: 'scripted', runs: 0, doms: [] as string[],
    capabilities: async () => ({ headless: true, mcp: true, schemaFlag: 'enforced' as const, reportsCost: false, resume: false, attach: false }),
    health: async () => ({ ok: true, version: 'scripted-1' }),
    async run(spec: JobSpec): Promise<HarnessResult> {
      self.runs++;
      const ok = (result: unknown): HarnessResult => ({ envelope: { ...doneEnvelope(spec), result }, rawFinalMessage: '', transcriptPath: '', exit: 'ok', usage: { wallMs: 1 } });
      if (spec.resultSchema.title !== 'scout.account') throw new Error(`unexpected template ${String(spec.resultSchema.title)}`);
      const s = spec.mcpServers[0]!;
      const c = new Client({ name: 'scripted-account-scout', version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL(s.url!), { requestInit: { headers: s.headers } }));
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await c.callTool({ name, arguments: args });
        const text = (r.content as { text: string }[])[0]!.text;
        if (r.isError) throw new Error(`${name}: ${text}`);
        return text;
      };
      const basset = o.credentials === 'basset';
      const start = o.start ?? '/servicing/admin';
      const ready = 'tr[data-status="ready"]:has-text("{{new.label}}")';
      try {
        await call('browser_navigate', { path: start });
        await call('browser_click', { selector: '#open-generator' });
        await call('browser_type', { selector: '#gen-note', text: '{{new.label}}' });
        if (basset) {
          await call('browser_type', { selector: '#gen-username', text: '{{new.username}}' });
          await call('browser_type', { selector: '#gen-password', text: '{{new.password}}' });
        }
        const modal = JSON.parse(await call('browser_snapshot', {})) as { evidence_ids: string[] };
        await call('browser_click', { selector: '#gen-submit' });
        const waited = JSON.parse(await call('browser_wait_until', { selector: ready, ...(o.reloadEveryS ? { reload_every_s: o.reloadEveryS } : {}) })) as { appeared: boolean };
        if (!waited.appeared) throw new Error('the row never appeared');
        if (!basset) await call('browser_click', { selector: 'tr:has-text("{{new.label}}") button.show' });
        const table = JSON.parse(await call('browser_snapshot', {})) as { evidence_ids: string[]; dom: string };
        self.doms.push(table.dom);
        const steps = [
          { action: 'goto', selector: null, value: start },
          { action: 'click', selector: '#open-generator', value: null },
          { action: 'type', selector: '#gen-note', value: '{{new.label}}' },
          ...(basset ? [{ action: 'type', selector: '#gen-username', value: '{{new.username}}' }, { action: 'type', selector: '#gen-password', value: '{{new.password}}' }] : []),
          { action: 'click', selector: '#gen-submit', value: null },
          { action: 'wait_until', selector: ready, value: o.reloadEveryS ? JSON.stringify({ reload_every_s: o.reloadEveryS }) : null },
          ...(basset ? [] : [
            { action: 'click', selector: 'tr:has-text("{{new.label}}") button.show', value: null },
            { action: 'capture', selector: 'tr:has-text("{{new.label}}") td.username', value: 'username' },
            { action: 'capture', selector: 'tr:has-text("{{new.label}}") td.password .pw', value: 'password' },
          ]),
        ];
        return ok({
          create_recipe: { steps, created_check: o.createdCheck ?? ready, label_field_found: true, label_note: null, evidence_ids: [...modal.evidence_ids, ...table.evidence_ids] },
          retire_recipe: { steps: [
            { action: 'goto', selector: null, value: start },
            { action: 'wait_for', selector: 'tr:has-text("{{target.label}}")', value: null },
            { action: 'click', selector: 'tr:has-text("{{target.label}}") button.deactivate', value: null },
          ], gone_check: 'tr[data-status="deactivated"]:has-text("{{target.label}}")', evidence_ids: table.evidence_ids },
          retire_note: null,
          changed_since_known: [],
        });
      } finally { await c.close(); }
    },
  };
  return self;
}

const dirs: string[] = [];
const ctxs: CoreContext[] = [];

function demoCtx(scout: HarnessAdapter, ac: Record<string, unknown> = {}): CoreContext & { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'basset-accounts-'));
  dirs.push(dir);
  const { config, secrets } = parseConfig({
    version: 1, name: 'accounts', db: join(dir, 'basset.db'),
    target: {
      base_url: DEMO, allowed_hosts: [new URL(DEMO).host],
      // Generated accounts sign in through the same demo login form as the admin.
      auth: { plugin: 'auth-form-login', options: { login_path: '/login' } },
      session: { reuse: true, dir: join(dir, 'sessions'), login_timeout_s: 5 },
      accounts: [{ id: 'admin', role: 'admin', username: 'admin@sink.test', password: '${ADMIN_PW}', email: 'admin@sink.test' }],
      denylist: { selectors: ['[data-danger]'], routes: ['/billing/cancel'] },
      account_creation: { enabled: true, creator_role: 'admin', roles: ['member'], start: '/servicing/admin', populate_timeout_s: 30,
        task: 'Open the servicing admin page, open the test account generator, fill out the modal, wait for the new row, then read its username and password',
        ...ac },
    },
    notifications: { sink_allowlist: { email_domains: ['sink.test'] } },
    harness: { default: 'scripted' },
    evidence: { plugin: 'evidence-local', options: { dir: join(dir, 'evidence') } },
  }, { ADMIN_PW: ADMIN_PASSWORD });
  const ctx = createContext(config, { runner: 'local', log: silentLog(), harnesses: new HarnessRegistry().register(scout), baseDir: dir, secrets });
  ctxs.push(ctx);
  return { ...ctx, dir };
}

const jobCtx = (ctx: CoreContext, kind = 'scout.refresh'): JobContext => {
  const { job } = ctx.queue.enqueue({ kind, subject: 'member', dedupeKey: `t:${Math.random()}`, createdBy: 'test' });
  return { ...ctx, job, params: {}, actor: `job:${job.id}`, signal: new AbortController().signal };
};

/** Signing in as the account works (a fresh, logged-out context through TargetAuth). */
async function canSignIn(ctx: CoreContext, id: string, account?: { id: string; role: string; username: string; password: string }): Promise<boolean> {
  const jc = jobCtx(ctx, 'crawl.ui');
  const runId = ctx.db.repos.runs.start({ jobId: jc.job.id, role: 'test' });
  try {
    const bj = await openBrowserJob(jc, { runId, actor: 'test', ...(account ? { account } : { accountId: id }), record: false, noEvidence: true });
    await bj.close();
    return true;
  } catch { return false; }
}

const filesUnder = (dir: string): string[] => !existsSync(dir) ? [] : readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name));

describe.skipIf(!DEMO)('learned account creation against the demo app', () => {
  beforeAll(async () => {
    await api('/api/test/generator', { method: 'DELETE' });
    await generator({ delay_ms: 3000, reload_only: false });
  });
  afterAll(async () => {
    await generator({ delay_ms: null, reload_only: null });
    for (const c of ctxs) { await c.mcp?.close(); c.db.close(); }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  let app: CoreContext & { dir: string };
  let appScout: ReturnType<typeof scriptedAccountScout>;
  let createdId = '';

  it('learns a credentials: app recipe, verifies it by replay and login, and burns the scout-pass account', async () => {
    appScout = scriptedAccountScout();
    app = demoCtx(appScout);
    const s = await runAccountScout(jobCtx(app), 'member', { reason: 'init' });
    expect(s.rejected).toEqual([]);
    expect(s.createActive).toBe(true);
    const facts = new Facts(app.db);
    const recipe = facts.activeOne('account_recipe', 'member', 'create:member');
    expect(recipe?.verify_detail).toMatch(/verified: replayed .* captured its username and password; member account signed in/);
    // The agent never saw a password: the Show-revealed cell was masked before the snapshot reached it.
    expect(appScout.doms.at(-1)).toContain('[masked]');
    const store = new ProvisionedAccounts(app.db);
    expect(store.get(s.exposedAccount!)?.status).toBe('exposed');
    expect(store.pooled('member').map((r) => r.id)).not.toContain(s.exposedAccount);
    // The retire recipe replayed cleanly on the verification account, but waits for a person.
    expect(s.retire?.passed).toBe(true);
    const retire = facts.list({ kind: 'retire_recipe' })[0]!;
    expect(retire.status).toBe('proposed');
    expect(retire.verify_detail).toMatch(/signing in as it now fails; waiting for a person to approve it/);
    expect(store.get(s.verificationAccount!)?.status).toBe('retired');
    expect(existsSync(accountSecretPath(app, s.verificationAccount!))).toBe(false);
  }, 180_000);

  it('createAccount replays the recipe with no model, captures the credentials into a 0600 file, and the account signs in', async () => {
    const before = appScout.runs;
    const c = await createAccount(jobCtx(app, 'accounts.create'), 'member');
    createdId = c.row.id;
    expect(appScout.runs).toBe(before);                   // the harness was not invoked
    expect(c.row.status).toBe('live');
    expect(c.row.notify).toBe(0);                          // generated.test is not a sink domain: never mailed
    const path = accountSecretPath(app, c.row.id);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const secret = JSON.parse(readFileSync(path, 'utf8')) as { username: string; password: string };
    expect(secret.username).toMatch(/@generated\.test$/);
    // The password exists only in the secret file: not in the DB, audit, facts or any evidence.
    const tables = app.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name);
    expect(tables.map((t) => JSON.stringify(app.db.all(`SELECT * FROM "${t}"`))).join('\n')).not.toContain(secret.password);
    for (const f of filesUnder(join(app.dir, 'evidence'))) expect(readFileSync(f).includes(secret.password)).toBe(false);
    expect(app.db.repos.audit.list({ limit: 500 }).filter((a) => a.action === 'account.created').map((a) => JSON.parse(a.detail!))).toContainEqual({ id: c.row.id, role: 'member' });
    expect(await canSignIn(app, c.row.id)).toBe(true);
  }, 120_000);

  it('after a person approves the retire recipe, retireAccount deactivates the account; login fails and the secret is gone', async () => {
    const facts = new Facts(app.db);
    const retire = facts.list({ kind: 'retire_recipe', status: 'proposed' })[0]!;
    facts.activate(retire.id, 'human:reviewer', 'human:reviewer');
    const store = new ProvisionedAccounts(app.db);
    const secret = JSON.parse(readFileSync(accountSecretPath(app, createdId), 'utf8')) as { username: string; password: string };
    const r = await retireAccount(jobCtx(app, 'accounts.maintain'), createdId);
    expect(r.status).toBe('retired');
    expect(store.get(createdId)?.status).toBe('retired');
    expect(existsSync(accountSecretPath(app, createdId))).toBe(false);
    expect(app.db.repos.audit.list({ limit: 500 }).some((a) => a.action === 'account.retire_denied_click' && a.subject === createdId)).toBe(true);
    expect(await canSignIn(app, createdId, { id: createdId, role: 'member', ...secret })).toBe(false);
  }, 120_000);

  it('the reload-only variant passes with reload_every_s, and fails cleanly at a short populate_timeout_s', async () => {
    await generator({ reload_only: true, delay_ms: 3000 });
    try {
      const scout = scriptedAccountScout({ reloadEveryS: 2 });
      const ctx = demoCtx(scout);
      const s = await runAccountScout(jobCtx(ctx), 'member');
      expect(s.createActive).toBe(true);
      // Same recipe, but the generator now takes longer than the cap.
      const short = demoCtx(scout, { populate_timeout_s: 2 });
      const recipe = new Facts(ctx.db).activeOne('account_recipe', 'member', 'create:member')!;
      new Facts(short.db).activate(new Facts(short.db).propose({ kind: 'account_recipe', accountRole: 'member', key: 'create:member', value: JSON.parse(recipe.value) }).id, 'test');
      await generator({ delay_ms: 8000 });
      await expect(createAccount(jobCtx(short, 'accounts.create'), 'member')).rejects.toThrow(/did not appear within populate_timeout_s \(2 s, reloading every 2 s\)/);
      const rows = new ProvisionedAccounts(short.db).list();
      expect(rows.map((r) => r.status)).toEqual(['orphaned']);
      expect(short.db.repos.audit.list({ limit: 100 }).some((a) => a.action === 'account.create_failed' && a.subject === 'member')).toBe(true);
    } finally {
      await generator({ reload_only: false, delay_ms: 3000 });
    }
  }, 300_000);

  it('credentials: basset types generated credentials into the modal, and the account signs in with them', async () => {
    const scout = scriptedAccountScout({ credentials: 'basset' });
    const ctx = demoCtx(scout, { credentials: 'basset', email_template: 'basset+{{rand}}@sink.test' });
    const s = await runAccountScout(jobCtx(ctx), 'member');
    expect(s.rejected).toEqual([]);
    expect(s.createActive).toBe(true);
    const c = await createAccount(jobCtx(ctx, 'accounts.create'), 'member');
    expect(c.row.username).toMatch(/^basset\+[0-9a-f]{8}@sink\.test$/);
    expect(c.row.notify).toBe(1);
    expect(await canSignIn(ctx, c.row.id)).toBe(true);
  }, 180_000);

  it('a recipe whose created_check never appears stays proposed and leaves the account orphaned (listed for a person)', async () => {
    const scout = scriptedAccountScout({ createdCheck: '#never-there' });
    const ctx = demoCtx(scout);
    const s = await runAccountScout(jobCtx(ctx), 'member');
    expect(s.createActive).toBe(false);
    expect(s.createDetail).toMatch(/created_check #never-there is not visible/);
    const recipe = new Facts(ctx.db).list({ kind: 'account_recipe' })[0]!;
    expect(recipe.status).toBe('proposed');
    const store = new ProvisionedAccounts(ctx.db);
    expect(store.get(s.verificationAccount ?? '')).toBeUndefined();     // the replay never reached a created account
    const orphan = store.list({ status: 'orphaned' });
    expect(orphan).toHaveLength(1);
    // `basset accounts list` shows it (packages/cli/test/cli.test.ts covers the listing itself).
    expect(orphan[0]!.label).toMatch(/^basset-[0-9a-f]{6}$/);
  }, 180_000);
});
