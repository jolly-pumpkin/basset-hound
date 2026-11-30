// Replaying learned account creation and retire recipes at runtime (design addendum 49). No model is
// involved: the core generates the {{new.*}} values, replays the active recipe as the creator,
// captures or keeps the credentials in a 0600 secret file, and records the account in
// provisioned_accounts so a person can always find it. Caps, the sink allowlist and the time cap are
// enforced here, before every creation.
import type { TestAccount } from '@basset/plugin-api';
import { Guard } from '@basset/browser';
import { iso } from '../clock.ts';
import { guardFor, openBrowserJob, type BrowserJob } from '../browser.ts';
import { Facts, parseFactValue } from '../facts.ts';
import { notifySinks } from '../jobs/crawl-notify.ts';
import type { CoreContext, JobContext } from '../jobs/types.ts';
import { fillSelector } from '../scout/placeholders.ts';
import { deleteAccountSecret, readAccountSecret, writeAccountSecret } from './secrets.ts';
import { runRecipeSteps } from './steps.ts';
import { ProvisionedAccounts, type ProvisionedRow } from './store.ts';
import type { AccountRecipeValue, RetireRecipeValue } from './validate.ts';
import { assertSinkEmail, emailOnSink, generateNewValues, newAccountAsTestAccount, registerSecretValues } from './values.ts';

export const PAUSE_KEY = 'accounts.paused';
export const RETIRE_QUEUE_KEY = 'accounts.retire_queue';
const retryKey = (id: string) => `accounts.retire_retried:${id}`;
/** The scout pass may create at most this many accounts per role per init (or refresh). */
export const SCOUT_PASS_MAX = 2;

export class AccountCreationError extends Error {}

const DAY_MS = 24 * 3600_000;

export function creationOn(ctx: Pick<CoreContext, 'config'>): boolean {
  return ctx.config.target.account_creation.enabled;
}

/** The configured account that performs creation (creator_role), or null for a logged-out signup. */
export function creatorAccount(ctx: Pick<CoreContext, 'config'>): TestAccount | null {
  const r = ctx.config.target.account_creation.creator_role;
  if (!r) return null;
  const a = ctx.config.target.accounts.find((x) => x.role === r);
  if (!a) throw new AccountCreationError(`no target.accounts entry has creator_role ${r}`);
  return a;
}

/** Why account creation is paused (a REAL_DATA refusal), or null. */
export function creationPaused(ctx: Pick<CoreContext, 'db'>): { reason: string; at: string } | null {
  return ctx.db.repos.settings.get<{ reason: string; at: string }>(PAUSE_KEY);
}

/** Stops account creation for the deployment until a person runs `basset accounts resume`. */
export function pauseCreation(ctx: Pick<CoreContext, 'db' | 'clock'>, reason: string, actor: string): void {
  if (creationPaused(ctx)) return;
  ctx.db.repos.settings.set(PAUSE_KEY, { reason, at: iso(ctx.clock.now()) });
  ctx.db.repos.audit.insert({ actor, action: 'accounts.paused', subject: 'accounts', detail: { reason } });
}

export function resumeCreation(ctx: Pick<CoreContext, 'db'>, actor: string): boolean {
  if (!creationPaused(ctx)) return false;
  ctx.db.repos.settings.delete(PAUSE_KEY);
  ctx.db.repos.audit.insert({ actor, action: 'accounts.resumed', subject: 'accounts' });
  return true;
}

/** Refuses a creation that the flag, the role list, a REAL_DATA pause or a cap does not allow. */
export function assertCanCreate(ctx: Pick<CoreContext, 'config' | 'db' | 'clock'>, role: string, o: { scoutPass?: boolean; jobId?: string } = {}): void {
  const a = ctx.config.target.account_creation;
  if (!a.enabled) throw new AccountCreationError('account creation is off (target.account_creation.enabled: false)');
  if (!a.roles.includes(role)) throw new AccountCreationError(`role ${role} is not in target.account_creation.roles`);
  const paused = creationPaused(ctx);
  if (paused) throw new AccountCreationError(`account creation is paused since ${paused.at} (${paused.reason}); a person clears it with \`basset accounts resume\``);
  const store = new ProvisionedAccounts(ctx.db);
  const alive = store.countAlive();
  if (alive >= a.max_live) {
    throw new AccountCreationError(`refused: ${alive} Basset-created accounts are alive and max_live is ${a.max_live}; retire some (\`basset accounts retire --expired\`, or clean up orphans by hand) or raise target.account_creation.max_live`);
  }
  const today = store.countSince(new Date(ctx.clock.now().getTime() - DAY_MS));
  if (today >= a.max_per_day) {
    throw new AccountCreationError(`refused: ${today} accounts were created in the last 24 h and max_per_day is ${a.max_per_day}`);
  }
  if (o.scoutPass && o.jobId && store.countByJob(o.jobId, role) >= SCOUT_PASS_MAX) {
    throw new AccountCreationError(`refused: the account scout may create at most ${SCOUT_PASS_MAX} ${role} accounts per run`);
  }
}

/** Opens a browser as the creator (logged in through TargetAuth, so session reuse applies), or logged out. */
async function creatorBrowser(ctx: JobContext, runId: string, actor: string, o: { allowDeniedSelectors?: boolean } = {}): Promise<BrowserJob> {
  const creator = creatorAccount(ctx);
  return openBrowserJob(ctx, { runId, actor, account: creator ?? ctx.config.target.accounts[0]!, login: Boolean(creator),
    record: false, noEvidence: true, allowDeniedSelectors: o.allowDeniedSelectors });
}

export interface CreatedAccount { row: ProvisionedRow; account: TestAccount }

/**
 * Replays a creation recipe with fresh generated values. The account is recorded (pending) right
 * before the first submitting step, so a half-created one can still be found; it becomes `status`
 * once created_check is visible and every capture produced a value. On failure the row is orphaned.
 */
export async function replayCreate(ctx: JobContext, role: string, recipe: AccountRecipeValue,
  o: { status?: 'live' | 'exposed'; scoutPass?: boolean; signal?: AbortSignal } = {}): Promise<CreatedAccount> {
  assertCanCreate(ctx, role, { scoutPass: o.scoutPass, jobId: ctx.job.id });
  const cfg = ctx.config.target.account_creation;
  const values = generateNewValues(ctx.config);
  // Right before each replay too, not only at config load: never type an address that gets real mail.
  if (cfg.credentials === 'basset') assertSinkEmail(ctx.config, values.email);
  const store = new ProvisionedAccounts(ctx.db);
  let row: ProvisionedRow | null = null;
  const record = () => {
    if (!row) row = store.insert({ role, label: values.label, status: 'pending', jobId: ctx.job.id, email: values.email ?? null,
      username: values.username ?? null, at: ctx.clock.now() });
  };
  const runId = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'accounts.create', mode: role });
  let bj: BrowserJob | null = null;
  try {
    bj = await creatorBrowser(ctx, runId, ctx.actor);
    const sinks = await notifySinks(ctx).catch(() => null);
    const since = new Date();
    const { captured } = await runRecipeSteps(recipe.steps, {
      ctx, bj, values, sinkAccount: newAccountAsTestAccount(role, values), sinks, since, onBeforeSubmit: record, signal: o.signal ?? ctx.signal,
    });
    record();
    const check = bj.job.page.locator(fillSelector(recipe.created_check, { label: values.label })).first();
    await check.waitFor({ state: 'visible', timeout: Math.max(ctx.config.target.session.login_timeout_s * 1000, 15_000) }).catch(() => {});
    if (!(await check.isVisible().catch(() => false))) {
      throw new AccountCreationError(`created_check ${recipe.created_check} is not visible after replaying the recipe`);
    }
    const username = captured.username ?? values.username;
    const password = captured.password ?? values.password;
    const missing = [!username && 'username', !password && 'password'].filter(Boolean);
    if (missing.length) throw new AccountCreationError(`the replay produced no ${missing.join(' or ')} (a capture step read an empty value)`);
    registerSecretValues(captured);
    const email = captured.email ?? values.email ?? (username!.includes('@') ? username : undefined);
    const r = row as ProvisionedRow | null;
    if (!r) throw new AccountCreationError('the account was never recorded');
    writeAccountSecret(ctx, r.id, { username: username!, password: password!, ...(email ? { email } : {}),
      ...(captured.phone ? { phone: captured.phone } : {}), ...(captured.login_url ? { login_url: captured.login_url } : {}) });
    // With credentials: app the app picks the address; one off the sink allowlist never gets mail from Basset.
    store.update(r.id, { username: username!, email: email ?? null, notify: emailOnSink(ctx.config, email), status: o.status ?? 'live' });
    const account: TestAccount = { id: r.id, role, username: username!, password: password!, ...(email ? { email } : {}),
      ...(captured.phone ? { phone: captured.phone } : {}), locale: 'en-US' };
    return { row: store.get(r.id)!, account };
  } catch (e) {
    const r = row as ProvisionedRow | null;
    if (r) store.update(r.id, { status: 'orphaned' });
    throw e;
  } finally {
    await bj?.close().catch(() => {});
    ctx.db.repos.runs.finish(runId, { outcome: 'done' });
  }
}

/** The active creation recipe for a role, or null. */
export function activeCreateRecipe(ctx: Pick<CoreContext, 'db'>, role: string): AccountRecipeValue | null {
  const f = new Facts(ctx.db).activeOne('account_recipe', role, `create:${role}`);
  return f ? parseFactValue<AccountRecipeValue>(f) : null;
}

/** The approved (active) retire recipe for a role, or null. */
export function activeRetireRecipe(ctx: Pick<CoreContext, 'db'>, role: string): RetireRecipeValue | null {
  const f = new Facts(ctx.db).activeOne('retire_recipe', role, `retire:${role}`);
  return f ? parseFactValue<RetireRecipeValue>(f) : null;
}

/**
 * The seam for other ways to make accounts (a later AccountProvider plugin, e.g. an IdP or admin
 * API). Only the recipe provider exists today.
 */
export interface AccountProvider {
  create(ctx: JobContext, role: string, o?: { handOut?: boolean }): Promise<CreatedAccount>;
  retire(ctx: JobContext, id: string): Promise<RetireResult>;
}

/** Creates one account by replaying the active recipe (audited; a failure is audited for scout.refresh). */
export async function createAccount(ctx: JobContext, role: string, o: { handOut?: boolean } = {}): Promise<CreatedAccount> {
  const actor = ctx.actor;
  try {
    assertCanCreate(ctx, role);
    const recipe = activeCreateRecipe(ctx, role);
    if (!recipe) throw new AccountCreationError(`no verified account creation recipe for role ${role}; run \`basset scout --accounts --role ${role}\``);
    const cap = new AbortController();
    const timer = setTimeout(() => cap.abort(), (ctx.config.target.account_creation.populate_timeout_s + 300) * 1000);
    const onAbort = () => cap.abort();
    ctx.signal.addEventListener('abort', onAbort);
    let created: CreatedAccount;
    try {
      created = await replayCreate(ctx, role, recipe, { signal: cap.signal });
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
    }
    if (o.handOut) new ProvisionedAccounts(ctx.db).update(created.row.id, { last_used_at: iso(ctx.clock.now()) });
    ctx.db.repos.audit.insert({ actor, action: 'account.created', subject: created.row.id, detail: { id: created.row.id, role } });
    return created;
  } catch (e) {
    ctx.db.repos.audit.insert({ actor, action: 'account.create_failed', subject: role, detail: { role, error: (e as Error).message.split('\n')[0] } });
    throw e;
  }
}

/** A provisioned account as a TestAccount (accountFor), from its row and secret file; null if not usable. */
export function provisionedTestAccount(ctx: Pick<CoreContext, 'db' | 'config' | 'baseDir'>, id: string): TestAccount | null {
  if (!/^acct_[a-z0-9]+$/.test(id)) return null;
  const row = new ProvisionedAccounts(ctx.db).get(id);
  if (!row || !['live', 'pending', 'exposed'].includes(row.status)) return null;
  const s = readAccountSecret(ctx, id);
  if (!s) return null;
  return { id, role: row.role, username: s.username, password: s.password, ...(s.email ? { email: s.email } : {}), ...(s.phone ? { phone: s.phone } : {}), locale: 'en-US' };
}

export interface RetireResult { id: string; status: ProvisionedRow['status']; detail: string }

/**
 * Retires an account Basset created by replaying the approved retire recipe with {{target.*}}
 * filled. Only ids in provisioned_accounts can be retired, never a configured account. Without an
 * approved recipe the account is marked orphaned and listed for a person to remove by hand.
 * `verifyRecipe` is for verification only: it replays a still-proposed recipe on the account the
 * verification itself created.
 */
export async function retireAccount(ctx: JobContext, id: string, o: { verifyRecipe?: RetireRecipeValue } = {}): Promise<RetireResult> {
  if (ctx.config.target.accounts.some((a) => a.id === id)) {
    throw new AccountCreationError(`refused: ${id} is a configured account in target.accounts; Basset only retires accounts it created`);
  }
  const store = new ProvisionedAccounts(ctx.db);
  const row = store.get(id);
  if (!row) throw new AccountCreationError(`refused: no account ${id} in provisioned_accounts`);
  if (row.status === 'retired') return { id, status: 'retired', detail: 'already retired' };
  const recipe = o.verifyRecipe ?? activeRetireRecipe(ctx, row.role);
  if (!recipe) {
    store.update(id, { status: 'orphaned' });
    ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'account.orphaned', subject: id, detail: { id, role: row.role, reason: 'no approved retire recipe' } });
    return { id, status: 'orphaned', detail: `no approved retire recipe for role ${row.role}; remove it by hand (label ${row.label}), then run \`basset accounts retire ${id} --by-hand\`` };
  }
  const runId = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'accounts.retire', mode: row.role });
  let bj: BrowserJob | null = null;
  try {
    bj = await creatorBrowser(ctx, runId, ctx.actor, { allowDeniedSelectors: true });
    const strictGuard = new Guard(guardFor(ctx, ctx.actor).rules);    // the real denylist, without its audit hook
    const target = { label: row.label, username: row.username, email: row.email };
    await runRecipeSteps(recipe.steps, {
      ctx, bj, target, sinkAccount: { id, role: row.role, username: row.username ?? row.label, password: '' }, sinks: null, since: new Date(),
      retire: { strictGuard, actor: ctx.actor, accountId: id }, signal: ctx.signal,
    });
    if (recipe.gone_check) {
      const gone = bj.job.page.locator(fillSelector(recipe.gone_check, { target })).first();
      await gone.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
      if (!(await gone.isVisible().catch(() => false))) throw new AccountCreationError(`gone_check ${recipe.gone_check} is not visible after the retire replay`);
    }
    store.update(id, { status: 'retired', retired_at: iso(ctx.clock.now()) });
    deleteAccountSecret(ctx, id);
    ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'account.retired', subject: id, detail: { id, role: row.role } });
    return { id, status: 'retired', detail: `replayed ${recipe.steps.length} retire step(s)` };
  } catch (e) {
    store.update(id, { status: 'retire_failed' });
    const detail = (e as Error).message.split('\n')[0]!;
    ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'account.retire_failed', subject: id, detail: { id, role: row.role, error: detail } });
    return { id, status: 'retire_failed', detail };
  } finally {
    await bj?.close().catch(() => {});
    ctx.db.repos.runs.finish(runId, { outcome: 'done' });
  }
}

/** A person removed the account by hand: mark it retired and delete its secret. */
export function markRetiredByHand(ctx: Pick<CoreContext, 'db' | 'config' | 'baseDir' | 'clock'>, id: string, actor: string): void {
  if (ctx.config.target.accounts.some((a) => a.id === id)) throw new AccountCreationError(`${id} is a configured account, not one Basset created`);
  const store = new ProvisionedAccounts(ctx.db);
  if (!store.get(id)) throw new AccountCreationError(`no account ${id} in provisioned_accounts`);
  store.update(id, { status: 'retired', retired_at: iso(ctx.clock.now()) });
  deleteAccountSecret(ctx, id);
  ctx.db.repos.audit.insert({ actor, action: 'account.retired_by_hand', subject: id, detail: { id } });
}

export const recipeProvider: AccountProvider = {
  create: (ctx, role, o) => createAccount(ctx, role, o),
  retire: (ctx, id) => retireAccount(ctx, id),
};

/** Queues an account for retirement by the next accounts.maintain run. */
export function queueRetire(ctx: Pick<CoreContext, 'db' | 'queue'>, id: string, actor: string): void {
  const q = ctx.db.repos.settings.get<string[]>(RETIRE_QUEUE_KEY) ?? [];
  if (!q.includes(id)) ctx.db.repos.settings.set(RETIRE_QUEUE_KEY, [...q, id]);
  ctx.queue.enqueue({ kind: 'accounts.maintain', dedupeKey: 'accounts.maintain:retire', params: { reason: 'retire queued' }, createdBy: actor });
}

export class PoolEmptyError extends AccountCreationError {}

/**
 * A fresh account for one crawl run: an unused one from the pool, else (only when the role's pool
 * size is 0) one created inline. The caller queues it for retirement after the run.
 */
export async function takeFreshAccount(ctx: JobContext, role: string): Promise<TestAccount> {
  if (!creationOn(ctx)) throw new AccountCreationError('fresh_account needs target.account_creation.enabled');
  const store = new ProvisionedAccounts(ctx.db);
  const row = store.take(role, ctx.clock.now());
  if (row) {
    const a = provisionedTestAccount(ctx, row.id);
    if (a) return a;
    store.update(row.id, { status: 'orphaned' });
  }
  if ((ctx.config.target.account_creation.pool[role] ?? 0) > 0) {
    ctx.queue.enqueue({ kind: 'accounts.maintain', dedupeKey: 'accounts.maintain:topup', params: { reason: 'pool empty' }, createdBy: ctx.actor });
    throw new PoolEmptyError(`the ${role} account pool is empty; accounts.maintain will refill it`);
  }
  return (await createAccount(ctx, role, { handOut: true })).account;
}

export interface MaintainSummary { retired: string[]; failed: string[]; orphaned: string[]; created: string[]; errors: string[] }

/** accounts.maintain: retire queued, exposed and expired accounts, retry retire_failed once, top up pools. */
export async function maintainAccounts(ctx: JobContext): Promise<MaintainSummary> {
  const out: MaintainSummary = { retired: [], failed: [], orphaned: [], created: [], errors: [] };
  const a = ctx.config.target.account_creation;
  const store = new ProvisionedAccounts(ctx.db);
  const now = ctx.clock.now().getTime();
  const queued = new Set(ctx.db.repos.settings.get<string[]>(RETIRE_QUEUE_KEY) ?? []);
  const expired = (r: ProvisionedRow) => now - Date.parse(r.created_at) > a.ttl_h * 3600_000;
  const due = store.list({ status: ['live', 'exposed', 'orphaned', 'pending'] }).filter((r) =>
    queued.has(r.id) || r.status === 'exposed' || expired(r) || (r.status === 'orphaned' && activeRetireRecipe(ctx, r.role)));
  const retry = store.list({ status: 'retire_failed' }).filter((r) => !ctx.db.repos.settings.get(retryKey(r.id)));
  for (const r of retry) ctx.db.repos.settings.set(retryKey(r.id), iso(ctx.clock.now()));
  for (const r of [...due, ...retry]) {
    const res = await retireAccount(ctx, r.id);
    (res.status === 'retired' ? out.retired : res.status === 'orphaned' ? out.orphaned : out.failed).push(r.id);
    queued.delete(r.id);
  }
  ctx.db.repos.settings.set(RETIRE_QUEUE_KEY, [...queued].filter((id) => store.get(id)?.status !== 'retired'));
  for (const [role, size] of Object.entries(a.pool)) {
    let have = store.pooled(role).length;
    while (have < size) {
      try {
        out.created.push((await createAccount(ctx, role)).row.id);
        have++;
      } catch (e) {
        out.errors.push(`${role}: ${(e as Error).message.split('\n')[0]}`);
        break;
      }
    }
  }
  return out;
}
