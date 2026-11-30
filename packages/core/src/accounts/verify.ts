// The account scout pass and its verification (design addendum 49), the same loop as the login
// scout (design addendum 31):
//   learn     scout.account creates one account with placeholders only and records a creation
//             recipe (and a retire recipe if the app has one). That account is burned: the agent
//             may have seen its password, so it is stored `exposed` and never used.
//   validate  validateAccountScout's rules; anything else is rejected and audited.
//   verify    code replays the creation recipe with fresh values (no model), checks created_check
//             and every capture, then logs in as the new account in a fresh context. Only a recipe
//             that passes both goes active.
//   retire    a retire recipe is checked by retiring the verification account and confirming it can
//             no longer log in, but it stays proposed until a person approves it in `basset notes review`.
import type { ScoutAccountResult } from '@basset/prompts';
import type { TestAccount } from '@basset/plugin-api';
import { runRole } from '../agent.ts';
import { openBrowserJob, type BrowserJob } from '../browser.ts';
import { Facts, parseFactValue, type FactRow } from '../facts.ts';
import { notifySinks } from '../jobs/crawl-notify.ts';
import type { JobContext } from '../jobs/types.ts';
import { syncLogin } from '../scout/recipe.ts';
import { runScout, type Verification } from '../scout/run.ts';
import { AccountCreationError, assertCanCreate, creatorAccount, pauseCreation, replayCreate, retireAccount, type CreatedAccount } from './provision.ts';
import { ProvisionedAccounts, type ProvisionedRow } from './store.ts';
import { validateAccountScout, type AccountRecipeValue, type RetireRecipeValue } from './validate.ts';
import { generateNewValues, newAccountAsTestAccount } from './values.ts';

export interface AccountScoutSummary {
  role: string;
  runId: string | null;
  outcome: string;
  refusal: string | null;
  proposed: number;
  /** The creation recipe verified and is active. */
  createActive: boolean;
  /** Why the creation recipe is not active, when it is not. */
  createDetail: string | null;
  /** The retire recipe's verification result (it stays proposed for a person). */
  retire: { factId: string; passed: boolean; detail: string } | null;
  retireNote: string | null;
  rejected: { what: string; reason: string }[];
  /** The account the scout made while learning (exposed), if any. */
  exposedAccount: string | null;
  /** The account the verification made, if any. */
  verificationAccount: string | null;
}

/** Facts the account scout sees as <known_facts>: the role's active creation and retire recipes. */
function knownAccountFacts(facts: Facts, role: string): string {
  return JSON.stringify(facts.active(role, ['account_recipe', 'retire_recipe']).filter((f) => f.account_role === role)
    .map((f) => ({ fact_key: f.key, kind: f.kind, value: parseFactValue(f) })));
}

/** True when `account` can sign in now, through TargetAuth in a fresh logged-out context. */
async function canLogIn(ctx: JobContext, account: TestAccount): Promise<{ ok: boolean; detail: string }> {
  const runId = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'scout.verify', mode: 'account-login' });
  let bj: BrowserJob | null = null;
  try {
    bj = await openBrowserJob(ctx, { runId, actor: ctx.actor, account, record: false, noEvidence: true, environment: false });
    await bj.session.navigate('/').catch(() => {});
    const ok = await bj.auth.isLoggedIn(bj.job.page as never).catch(() => false);
    return ok ? { ok: true, detail: `${account.role} account signed in through ${bj.auth.constructor.name}` }
      : { ok: false, detail: 'logged in, but the logged-in check is not visible' };
  } catch (e) {
    return { ok: false, detail: `login failed: ${(e as Error).message.split('\n')[0]}` };
  } finally {
    await bj?.close().catch(() => {});
    ctx.db.repos.runs.finish(runId, { outcome: 'done' });
  }
}

/**
 * Verifies a creation recipe: replays it with fresh values as the creator, then logs in as the new
 * account (learning the role's login with the login scout first if the role has none).
 */
export async function verifyAccountRecipe(ctx: JobContext, role: string, recipe: AccountRecipeValue):
  Promise<Verification & { created?: CreatedAccount }> {
  let created: CreatedAccount;
  try {
    created = await replayCreate(ctx, role, recipe, { scoutPass: true });
  } catch (e) {
    return { passed: false, detail: `replay failed: ${(e as Error).message.split('\n')[0]}` };
  }
  const facts = new Facts(ctx.db, ctx.secrets ?? []);
  const hasLogin = Boolean(ctx.config.target.auth) || Boolean(facts.activeOne('login_recipe', role, 'login') && facts.activeOne('logged_in_check', role, 'logged_in'));
  let login: { ok: boolean; detail: string };
  if (hasLogin) {
    login = await canLogIn(ctx, created.account);
  } else {
    // Generated accounts often sign in with a plain form even when admins use SSO: learn it per role.
    const s = await runScout(ctx, role, { reason: 'account creation: learn how created accounts sign in', account: created.account });
    login = s.loginActive ? { ok: true, detail: `the login scout learned and verified how ${role} accounts sign in, using the created account` }
      : { ok: false, detail: `the login scout could not verify a login for ${role} with the created account (${s.refusal ?? s.outcome})` };
  }
  const captured = recipe.credentials === 'app' ? 'captured its username and password' : 'typed generated credentials';
  return login.ok
    ? { passed: true, detail: `replayed ${recipe.steps.length} step(s) with fresh values, ${recipe.created_check} appeared, ${captured}; ${login.detail}`, created }
    : { passed: false, detail: `the account was created but cannot sign in: ${login.detail}`, created };
}

/**
 * Checks a retire recipe on the verification account: replays it, then confirms the account can no
 * longer sign in. Never activates it.
 */
export async function verifyRetireRecipe(ctx: JobContext, recipe: RetireRecipeValue, created: CreatedAccount): Promise<Verification> {
  const res = await retireAccount(ctx, created.row.id, { verifyRecipe: recipe });
  if (res.status !== 'retired') return { passed: false, detail: `retire replay failed: ${res.detail}` };
  const after = await canLogIn(ctx, created.account);
  return after.ok ? { passed: false, detail: 'the retire recipe replayed, but the account can still sign in' }
    : { passed: true, detail: `retired the verification account (${res.detail}); signing in as it now fails` };
}

export interface RunAccountScoutOptions { reason?: string | null }

/** Runs the account scout for one role, then validates, verifies and activates (or proposes) what it found. */
export async function runAccountScout(ctx: JobContext, role: string, o: RunAccountScoutOptions = {}): Promise<AccountScoutSummary> {
  const a = ctx.config.target.account_creation;
  const summary: AccountScoutSummary = { role, runId: null, outcome: 'failed', refusal: null, proposed: 0, createActive: false, createDetail: null,
    retire: null, retireNote: null, rejected: [], exposedAccount: null, verificationAccount: null };
  if (!a.enabled) { summary.createDetail = 'target.account_creation is off'; return summary; }
  if (!a.roles.includes(role)) { summary.createDetail = `role ${role} is not in target.account_creation.roles`; return summary; }
  try {
    assertCanCreate(ctx, role, { scoutPass: true, jobId: ctx.job.id });
  } catch (e) {
    summary.createDetail = (e as Error).message;
    return summary;
  }
  const facts = new Facts(ctx.db, ctx.secrets ?? []);
  const store = new ProvisionedAccounts(ctx.db);
  const values = generateNewValues(ctx.config);
  const creator = creatorAccount(ctx);
  let exposed: ProvisionedRow | null = null;
  const browserRun = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'scout.browser', mode: `account:${role}` });
  const bj = await openBrowserJob(ctx, { runId: browserRun, actor: ctx.actor, account: creator ?? ctx.config.target.accounts[0]!, login: Boolean(creator),
    scout: true, environment: Boolean(creator), accountScout: { role, values, onCreating: () => {
      // The account the agent creates is burned from the start: stored exposed, never used.
      exposed ??= store.insert({ role, label: values.label, status: 'exposed', jobId: ctx.job.id, email: values.email ?? null,
        username: values.username ?? null, at: ctx.clock.now() });
    } } });
  const jobStart = new Date();
  let result: ScoutAccountResult | null = null;
  let proposed: FactRow[] = [];
  try {
    const sinks = await notifySinks(ctx).catch(() => null);
    const newAcct = newAccountAsTestAccount(role, values);
    const res = await runRole(ctx, {
      role: 'scout', template: 'scout.account', job: ctx.job, signal: ctx.signal, accountRole: creator?.role ?? null,
      handlers: {
        ...bj.handlers(),
        'sink.messages': async () => {
          const out: unknown[] = [];
          if (sinks?.email && newAcct.email) {
            for (const m of await sinks.email.list({ to: newAcct.email, since: jobStart, channel: 'email' })) {
              out.push({ id: m.id, channel: 'email', to: '{{new.email}}', subject: m.subject, received_at: m.receivedAt });
            }
          }
          return out;
        },
      },
      slots: {
        job_json: JSON.stringify({ job_id: ctx.job.id, task: a.task, start: a.start, role, creator_role: a.creator_role,
          credentials: a.credentials, base_url: ctx.config.target.base_url, allowed_hosts: ctx.config.target.allowed_hosts,
          populate_timeout_s: a.populate_timeout_s, sink_address: newAcct.email ? '{{new.email}}' : null }),
        active_facts_for_role: knownAccountFacts(facts, role),
        refresh_reason: o.reason ?? 'none',
      },
    });
    summary.runId = res.runId;
    summary.outcome = res.outcome;
    summary.refusal = res.envelope?.refusal?.code ?? null;
    result = (res.envelope?.result as ScoutAccountResult | null) ?? null;
    if (res.envelope?.refusal) {
      ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'scout.refused', subject: `account:${role}`, detail: res.envelope.refusal });
      if (res.envelope.refusal.code === 'REAL_DATA') pauseCreation(ctx, `the account scout for ${role} refused REAL_DATA`, ctx.actor);
    }
    if (result) {
      summary.retireNote = result.retire_note;
      const v = validateAccountScout(result, { role, credentials: a.credentials, runEvidence: new Set([...bj.session.evidenceIds]),
        allowedHosts: ctx.config.target.allowed_hosts, baseUrl: ctx.config.target.base_url });
      summary.rejected = v.rejected;
      for (const r of v.rejected) ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'fact.rejected_by_code', subject: role, detail: r });
      proposed = v.proposals.map((p) => facts.propose({ ...p, sourceRunId: res.runId }));
      summary.proposed = proposed.length;
      for (const c of result.changed_since_known) {
        ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'scout.changed_since_known', subject: c.fact_key, detail: { role, status: c.status } });
      }
    }
  } finally {
    await bj.close().catch(() => {});
    ctx.db.repos.runs.finish(browserRun, { outcome: 'done' });
  }
  summary.exposedAccount = (exposed as ProvisionedRow | null)?.id ?? null;

  const createFact = proposed.find((f) => f.kind === 'account_recipe');
  const retireFact = proposed.find((f) => f.kind === 'retire_recipe');
  let created: CreatedAccount | undefined;
  if (createFact) {
    const v = await verifyAccountRecipe(ctx, role, parseFactValue<AccountRecipeValue>(createFact));
    created = v.created;
    summary.verificationAccount = created?.row.id ?? null;
    facts.recordVerification(createFact.id, v.passed, v.detail);
    if (v.passed) { facts.activate(createFact.id, ctx.actor); summary.createActive = true; } else summary.createDetail = v.detail;
  } else {
    summary.createActive = Boolean(facts.activeOne('account_recipe', role, `create:${role}`));
    summary.createDetail = summary.createActive ? 'kept the active recipe (the scout proposed no new one)'
      : summary.refusal ? `the scout refused: ${summary.refusal}` : summary.rejected.find((r) => r.what === 'account_recipe')?.reason ?? 'the scout recorded no creation recipe';
  }
  if (retireFact) {
    if (created && summary.createActive) {
      const r = await verifyRetireRecipe(ctx, parseFactValue<RetireRecipeValue>(retireFact), created);
      // Shown to the reviewer; the fact stays proposed whatever the result (it deletes or disables users).
      facts.recordVerification(retireFact.id, r.passed, `${r.detail}; waiting for a person to approve it in \`basset notes review\``);
      summary.retire = { factId: retireFact.id, passed: r.passed, detail: r.detail };
      ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'retire_recipe.awaiting_approval', subject: retireFact.id, detail: { role, passed: r.passed } });
    } else {
      facts.recordVerification(retireFact.id, false, 'not checked: the creation recipe did not verify, so there was no account to retire');
      summary.retire = { factId: retireFact.id, passed: false, detail: 'not checked (no verified creation)' };
    }
  }
  // The verification account goes into the pool, unless the role keeps no pool: then it is retired
  // (orphaned for a person when no retire recipe is approved yet).
  if (created && new ProvisionedAccounts(ctx.db).get(created.row.id)?.status === 'live' && !(a.pool[role] ?? 0)) {
    await retireAccount(ctx, created.row.id).catch((e: unknown) => {
      if (!(e instanceof AccountCreationError)) throw e;
    });
  }
  syncLogin(ctx);
  return summary;
}

/** One printable line per role for `basset init` / `basset scout --accounts`. */
export function accountScoutLines(s: AccountScoutSummary): string[] {
  const lines = [`accounts ${s.role}: ${s.outcome}${s.refusal ? ` (${s.refusal})` : ''}; creation recipe ${s.createActive ? 'verified and active' : `NOT active${s.createDetail ? ` (${s.createDetail})` : ''}`}`
    + `${s.rejected.length ? `; ${s.rejected.length} rejected` : ''}`];
  if (s.retire) lines.push(`accounts ${s.role}: retire recipe ${s.retire.passed ? 'replayed cleanly' : 'did not verify'} (${s.retire.detail}); it stays proposed until you approve it in \`basset notes review\``);
  else if (s.retireNote) lines.push(`accounts ${s.role}: no retire recipe (${s.retireNote}); created accounts will be listed as orphaned for you to remove`);
  if (s.exposedAccount) lines.push(`accounts ${s.role}: the account the scout made while learning (${s.exposedAccount}) is marked exposed and will be retired, never used`);
  if (!s.createActive) lines.push(`accounts ${s.role}: account creation is optional; fix the above and rerun \`basset scout --accounts --role ${s.role}\``);
  return lines;
}
