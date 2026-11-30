// Stage 2 of the scout (technical design, "Onboarding scout"; prompt templates doc, "Scout"): one
// scout run per account role, using the same MCP browser tools as crawlers, then code checks:
//   validate  every recipe value is a placeholder or a path on an allowed host; every fact cites
//             evidence its own run produced. Anything else is rejected and audited.
//   verify    replays the login recipe in a fresh context and checks the logged-in selector (and that
//             it is absent before signing in); replays each dismissal; waits for each readiness
//             selector; re-runs scout.notify_probe for notification facts. Quirks cannot be checked
//             by code and stay proposed for a human.
// Only verified facts go active (design addendum 31); a refreshed fact replaces an active one only
// if it verifies. Notes are re-rendered and auth-recipe's store is synced afterwards.
import type { ScoutResult } from '@basset/prompts';
import { runRole } from '../agent.ts';
import { openBrowserJob, type BrowserJob } from '../browser.ts';
import { Facts, parseFactValue, type FactKind, type FactRow, type ProposeFact } from '../facts.ts';
import { addressOf, notifySinks, runSteps } from '../jobs/crawl-notify.ts';
import type { JobContext } from '../jobs/types.ts';
import { JobFailure } from '../jobs/types.ts';
import type { TestAccount } from '@basset/plugin-api';
import { iso } from '../clock.ts';
import { writeNotes } from './notes.ts';
import { isPlaceholder, placeholdersIn } from './placeholders.ts';
import { syncLogin } from './recipe.ts';
import { saveSession, sessionReuse } from '../auth/sessions.ts';

export interface ScoutSummary {
  role: string;
  runId: string | null;
  outcome: string;
  refusal: string | null;
  proposed: number;
  activated: string[];
  unverified: { key: string; kind: FactKind; detail: string }[];
  rejected: { what: string; reason: string }[];
  /** An active login recipe exists for the role after this run. */
  loginActive: boolean;
}

type Recipe = NonNullable<ScoutResult['login_recipe']>;

export function onAllowedHost(value: string, allowed: string[], base: string): boolean {
  if (value.startsWith('/')) return true;
  try { const u = new URL(value, base); return allowed.includes(u.host) || allowed.includes(u.hostname); } catch { return false; }
}

/**
 * Turns a scout result into fact proposals. Facts that break the rules are returned as rejected.
 */
export function validateScout(r: ScoutResult, o: { role: string; runEvidence: ReadonlySet<string>; allowedHosts: string[]; baseUrl: string }):
  { proposals: ProposeFact[]; rejected: { what: string; reason: string }[] } {
  const proposals: ProposeFact[] = [];
  const rejected: { what: string; reason: string }[] = [];
  const cites = (what: string, ids: string[]) => {
    if (!ids.length) { rejected.push({ what, reason: 'cites no evidence' }); return false; }
    const bad = ids.filter((id) => !o.runEvidence.has(id));
    if (bad.length) { rejected.push({ what, reason: `cites evidence this run did not produce: ${bad.join(', ')}` }); return false; }
    return true;
  };
  const p = (kind: FactKind, key: string, value: unknown, note: string) => proposals.push({ kind, accountRole: o.role, key, value, note });

  if (r.login_recipe) {
    const rec: Recipe = r.login_recipe;
    const bad = rec.steps.find((s) => {
      if (s.value === null) return false;
      if (s.action === 'goto') return !onAllowedHost(s.value, o.allowedHosts, o.baseUrl);
      if (s.action === 'type') return !isPlaceholder(s.value);
      return !(isPlaceholder(s.value) || onAllowedHost(s.value, o.allowedHosts, o.baseUrl));
    });
    const acct = rec.steps.find((s) => s.action === 'wait_until' || s.action === 'capture');
    const foreign = rec.steps.find((s) => s.value && placeholdersIn(s.value).some((n) => n.startsWith('new.') || n.startsWith('target.')));
    if (foreign) rejected.push({ what: 'login_recipe', reason: `a login recipe cannot use ${foreign.value} (account creation placeholders)` });
    else if (acct) rejected.push({ what: 'login_recipe', reason: `a login recipe cannot use ${acct.action} (account creation recipes only)` });
    else if (bad) rejected.push({ what: 'login_recipe', reason: `step value "${bad.value}" is neither a placeholder nor a path on an allowed host` });
    else if (rec.steps.some((s) => s.action !== 'goto' && s.action !== 'read_sink' && !s.selector)) rejected.push({ what: 'login_recipe', reason: 'a step needs a selector' });
    else if (cites('login_recipe', rec.evidence_ids)) p('login_recipe', 'login', { method: rec.method, steps: rec.steps }, `signs in by ${rec.method}`);
  }
  if (r.logged_in_check && cites('logged_in_check', r.logged_in_check.evidence_ids)) {
    p('logged_in_check', 'logged_in', { selector: r.logged_in_check.selector, session_note: r.logged_in_check.session_note },
      `signed in when ${r.logged_in_check.selector} is visible`);
  }
  for (const i of r.interruptions) {
    if (cites(`interruption ${i.name}`, i.evidence_ids)) {
      p('interruption', `interruption:${i.name}`, { name: i.name, dismiss_selector: i.dismiss_selector, persists_after_dismiss: i.persists_after_dismiss },
        `${i.name}: dismiss with ${i.dismiss_selector}`);
    }
  }
  for (const x of r.readiness) {
    if (!x.ready_selector && !x.gone_selector) { rejected.push({ what: `readiness ${x.route}`, reason: 'names no selector' }); continue; }
    if (!onAllowedHost(x.route, o.allowedHosts, o.baseUrl)) { rejected.push({ what: `readiness ${x.route}`, reason: 'route is not on an allowed host' }); continue; }
    const path = x.route.startsWith('/') ? x.route : new URL(x.route, o.baseUrl).pathname;
    if (cites(`readiness ${x.route}`, x.evidence_ids)) {
      p('readiness', `route:${path}:readiness`, { route: path, ready_selector: x.ready_selector, gone_selector: x.gone_selector }, `${path} readiness`);
    }
  }
  for (const n of r.notifications) {
    if (!/^\{\{\s*account\.(email|phone)\s*\}\}$/.test(n.to)) { rejected.push({ what: `notification ${n.channel}`, reason: `"to" must be {{account.email}} or {{account.phone}}, not a value` }); continue; }
    if (cites(`notification ${n.channel}`, n.evidence_ids)) p('notification', `notify:${n.channel}`, { channel: n.channel, to: n.to, delay_s: n.delay_s }, `${n.channel} to ${n.to}`);
  }
  r.quirks.forEach((q, i) => {
    if (cites(`quirk ${i + 1}`, q.evidence_ids)) p('quirk', `quirk:${q.route ?? '*'}:${q.note.slice(0, 60).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, { note: q.note, route: q.route }, q.note);
  });
  return { proposals, rejected };
}

export interface Verification {
  passed: boolean; detail: string;
  /** verifyLogin: the path where the logged-in check was seen. */
  path?: string;
  /** verifyLogin with target.session.reuse on: the logged-in storage state (kept in memory, never stored with the fact). */
  state?: unknown;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Replays a login recipe in a fresh, logged-out context and checks the logged-in selector. */
export async function verifyLogin(ctx: JobContext, accountId: string, rec: Recipe | { method: string; steps: Recipe['steps'] }, selector: string): Promise<Verification> {
  const runId = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'scout.verify', mode: 'login' });
  let bj: BrowserJob | null = null;
  try {
    bj = await openBrowserJob(ctx, { runId, actor: ctx.actor, accountId, login: false, scout: true, record: false, environment: false });
    const page = bj.job.page;
    const timeout = ctx.config.target.session.login_timeout_s * 1000;
    await bj.session.navigate('/');
    if (await page.locator(selector).first().isVisible().catch(() => false)) {
      return { passed: false, detail: `${selector} is visible before signing in, so it does not tell signed-in from signed-out` };
    }
    const h = bj.handlers();
    for (const s of rec.steps) {
      switch (s.action) {
        case 'goto': await bj.session.navigate(s.value ?? '/'); break;
        case 'click': await bj.session.click(s.selector!); break;
        case 'type': await h['browser.type']!({ selector: s.selector!, text: s.value ?? '' }, { role: 'scout', jobId: ctx.job.id, runId, exp: 0 }); break;
        case 'wait_for': await page.locator(s.selector!).first().waitFor({ state: 'visible', timeout }); break;
        case 'read_sink': await wait(2000); break;
      }
    }
    await page.locator(selector).first().waitFor({ state: 'visible', timeout }).catch(() => {});
    const ok = await page.locator(selector).first().isVisible().catch(() => false);
    const state = ok && sessionReuse(ctx.config) ? await bj.job.context.storageState() : undefined;
    return ok ? { passed: true, detail: `replayed ${rec.steps.length} step(s) in a fresh context; ${selector} is visible on ${new URL(page.url()).pathname}`, path: new URL(page.url()).pathname, state }
      : { passed: false, detail: `after replaying the recipe, ${selector} is not visible (at ${page.url()})` };
  } catch (e) {
    return { passed: false, detail: `replay failed: ${(e as Error).message}` };
  } finally {
    await bj?.close().catch(() => {});
    ctx.db.repos.runs.finish(runId, { outcome: 'done' });
  }
}

/** Checks interruption, readiness and notification facts in a fresh logged-in context. */
export async function verifyEnvironmentFacts(ctx: JobContext, accountId: string, facts: FactRow[]): Promise<Map<string, Verification>> {
  const out = new Map<string, Verification>();
  const ui = facts.filter((f) => f.kind === 'interruption' || f.kind === 'readiness');
  for (const f of facts) if (f.kind === 'quirk') out.set(f.id, { passed: false, detail: 'quirks cannot be checked by code; a person reviews them' });
  if (ui.length) {
    const runId = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'scout.verify', mode: 'environment' });
    let bj: BrowserJob | null = null;
    try {
      bj = await openBrowserJob(ctx, { runId, actor: ctx.actor, accountId, record: false, environment: false });
      const page = bj.job.page;
      for (const f of ui) {
        try {
          if (f.kind === 'interruption') {
            const v = parseFactValue<{ name: string; dismiss_selector: string; persists_after_dismiss: boolean }>(f);
            await bj.session.navigate('/');
            const loc = () => page.locator(v.dismiss_selector).first();
            const shown = await loc().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
            if (!shown) { out.set(f.id, { passed: false, detail: `${v.dismiss_selector} did not appear` }); continue; }
            await bj.session.click(v.dismiss_selector);
            const gone = await loc().waitFor({ state: 'hidden', timeout: 5000 }).then(() => true, () => false);
            if (!gone) { out.set(f.id, { passed: false, detail: `clicking ${v.dismiss_selector} did not dismiss it` }); continue; }
            await page.reload({ waitUntil: 'domcontentloaded' });
            const back = await loc().waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
            out.set(f.id, back === !v.persists_after_dismiss
              ? { passed: true, detail: `dismissed with ${v.dismiss_selector}; ${back ? 'comes back' : 'stays dismissed'} after a reload, as claimed` }
              : { passed: false, detail: `dismissal ${back ? 'did not persist' : 'persisted'} after a reload, unlike the claim` });
          } else {
            const v = parseFactValue<{ route: string; ready_selector: string | null; gone_selector: string | null }>(f);
            await bj.session.navigate(v.route);
            if (v.ready_selector) await page.locator(v.ready_selector).first().waitFor({ state: 'visible', timeout: 15_000 });
            if (v.gone_selector) await page.locator(v.gone_selector).first().waitFor({ state: 'hidden', timeout: 15_000 });
            out.set(f.id, { passed: true, detail: `on ${v.route}: ${[v.ready_selector && `${v.ready_selector} appeared`, v.gone_selector && `${v.gone_selector} disappeared`].filter(Boolean).join(', ')}` });
          }
        } catch (e) {
          out.set(f.id, { passed: false, detail: (e as Error).message.split('\n')[0]! });
        }
      }
    } catch (e) {
      for (const f of ui) if (!out.has(f.id)) out.set(f.id, { passed: false, detail: `could not open a logged-in context: ${(e as Error).message}` });
    } finally {
      await bj?.close().catch(() => {});
      ctx.db.repos.runs.finish(runId, { outcome: 'done' });
    }
  }
  for (const f of facts.filter((x) => x.kind === 'notification')) out.set(f.id, await verifyNotification(ctx, f));
  return out;
}

/** Re-runs the role's scout.notify_probe flow and checks the claimed address receives it in time. */
export async function verifyNotification(ctx: JobContext, f: FactRow): Promise<Verification> {
  const flowId = f.account_role ? ctx.config.scout.notify_probe[f.account_role] : undefined;
  if (!flowId) return { passed: false, detail: `no scout.notify_probe flow for role ${f.account_role}` };
  const flow = ctx.config.notifications.flows.find((x) => x.id === flowId);
  if (!flow || flow.via !== 'ui') return { passed: false, detail: `scout.notify_probe names ${flowId}, which is not a via: ui flow` };
  const v = parseFactValue<{ channel: 'email' | 'sms'; to: string; delay_s: number }>(f);
  const account = ctx.config.target.accounts.find((a) => a.id === flow.account) ?? ctx.config.target.accounts.find((a) => a.role === f.account_role);
  if (!account) return { passed: false, detail: 'no account for the probe flow' };
  const to = addressOf(account, v.channel);
  const sinks = await notifySinks(ctx);
  const sink = v.channel === 'email' ? sinks.email : sinks.sms;
  if (!sink) return { passed: false, detail: `notifications.sink.${v.channel} is not set` };
  const runId = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'scout.verify', mode: 'notification' });
  let bj: BrowserJob | null = null;
  try {
    await sink.clear?.(to);
    bj = await openBrowserJob(ctx, { runId, actor: ctx.actor, accountId: account.id, record: false });
    const t0 = new Date();
    const steps = flow.steps ?? [];
    await runSteps(bj, [...(flow.start && steps[0]?.action !== 'navigate' ? [{ action: 'navigate' as const, target: flow.start }] : []), ...steps], account);
    const deadline = t0.getTime() + Math.max(2 * v.delay_s, 10) * 1000;
    while (Date.now() < deadline) {
      const got = await sink.list({ to, since: new Date(t0.getTime() - 1000), channel: v.channel });
      if (got.length) {
        const s = (Date.parse(got[0]!.receivedAt) - t0.getTime()) / 1000;
        return { passed: true, detail: `flow ${flowId}: ${v.channel} reached ${v.to} after ${Math.max(0, s).toFixed(1)} s` };
      }
      await wait(500);
    }
    return { passed: false, detail: `flow ${flowId}: nothing reached ${v.to} within ${Math.max(2 * v.delay_s, 10)} s` };
  } catch (e) {
    return { passed: false, detail: (e as Error).message.split('\n')[0]! };
  } finally {
    await bj?.close().catch(() => {});
    ctx.db.repos.runs.finish(runId, { outcome: 'done' });
  }
}

/** Activates verified proposals; returns ids activated. Failed ones keep the old active fact. */
function settle(ctx: JobContext, facts: Facts, f: FactRow, v: Verification, summary: ScoutSummary): void {
  facts.recordVerification(f.id, v.passed, v.detail);
  if (v.passed) { facts.activate(f.id, ctx.actor); summary.activated.push(f.id); } else summary.unverified.push({ key: f.key, kind: f.kind, detail: v.detail });
}

/** Facts the scout prompt sees as <known_facts> for a role. */
export function knownFactsFor(facts: Facts, role: string): string {
  // Account creation and retire recipes go only to the account scout (design addendum 49).
  return JSON.stringify(facts.active(role).filter((f) => !['capability', 'account_recipe', 'retire_recipe'].includes(f.kind))
    .map((f) => ({ fact_key: f.key, kind: f.kind, value: parseFactValue(f) })));
}

export interface RunScoutOptions {
  /** Why: 'init', 'manual', or a refresh reason (fills <failure_context>). */
  reason?: string | null;
  /** The capability probe's results, as text for <capabilities>. Default: active capability facts. */
  probeResults?: string;
  /**
   * Learn the login with this account instead of the role's configured one: an account Basset just
   * created for a role that has no login recipe yet (design addendum 49).
   */
  account?: TestAccount;
}

/** Runs the scout for one account role, then validates, verifies and activates what it found. */
export async function runScout(ctx: JobContext, role: string, o: RunScoutOptions = {}): Promise<ScoutSummary> {
  const account = o.account ?? ctx.config.target.accounts.find((a) => a.role === role);
  if (!account) throw new JobFailure(`no test account has role ${role}`);
  const facts = new Facts(ctx.db, ctx.secrets ?? []);
  const summary: ScoutSummary = { role, runId: null, outcome: 'failed', refusal: null, proposed: 0, activated: [], unverified: [], rejected: [], loginActive: false };
  const t = ctx.config.target;
  const probe = o.probeResults ?? JSON.stringify(facts.active(null, ['capability']).map((f) => ({ key: f.key, ...parseFactValue<object>(f) })));
  const flowId = ctx.config.scout.notify_probe[role];
  const flow = flowId ? ctx.config.notifications.flows.find((f) => f.id === flowId) : undefined;
  const browserRun = ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'scout.browser', mode: role });
  const bj = await openBrowserJob(ctx, { runId: browserRun, actor: ctx.actor, accountId: account.id, account, login: false, scout: true, environment: false });
  const jobStart = new Date();
  let result: ScoutResult | null = null;
  try {
    const sinks = await notifySinks(ctx).catch(() => null);
    const res = await runRole(ctx, {
      role: 'scout', job: ctx.job, signal: ctx.signal, accountRole: role,
      handlers: {
        ...bj.handlers(),
        'sink.messages': async () => {
          const out: unknown[] = [];
          for (const [ch, sink, to] of [['email', sinks?.email, account.email], ['sms', sinks?.sms, account.phone]] as const) {
            if (!sink || !to) continue;
            for (const m of await sink.list({ to, since: jobStart, channel: ch })) {
              out.push({ id: m.id, channel: ch, to: ch === 'email' ? '{{account.email}}' : '{{account.phone}}', subject: m.subject, received_at: m.receivedAt });
            }
          }
          return out;
        },
      },
      slots: {
        job_json: JSON.stringify({ job_id: ctx.job.id, account_role: role, base_url: t.base_url, allowed_hosts: t.allowed_hosts,
          notify_probe: flow ? { flow: flow.id, task: flow.task, start: flow.start ?? null } : null,
          sink_addresses: { email: account.email ? '{{account.email}}' : null, phone: account.phone ? '{{account.phone}}' : null } }),
        probe_results: probe,
        active_facts_for_role: knownFactsFor(facts, role),
        refresh_reason: o.reason ?? 'none',
      },
    });
    summary.runId = res.runId;
    summary.outcome = res.outcome;
    summary.refusal = res.envelope?.refusal?.code ?? null;
    result = (res.envelope?.result as ScoutResult | null) ?? null;
    if (res.envelope?.refusal) {
      ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'scout.refused', subject: role, detail: res.envelope.refusal });
    }
    if (result) {
      const evidence = new Set([...bj.session.evidenceIds]);
      const v = validateScout(result, { role, runEvidence: evidence, allowedHosts: t.allowed_hosts, baseUrl: t.base_url });
      summary.rejected = v.rejected;
      for (const r of v.rejected) ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'fact.rejected_by_code', subject: role, detail: r });
      const proposed = v.proposals.map((p) => facts.propose({ ...p, sourceRunId: res.runId }));
      summary.proposed = proposed.length;
      for (const c of result.changed_since_known) {
        ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'scout.changed_since_known', subject: c.fact_key, detail: { role, status: c.status } });
      }
      await bj.close();
      await verifyAndActivate(ctx, facts, role, account.id, proposed, summary);
    }
  } finally {
    await bj.close().catch(() => {});
    ctx.db.repos.runs.finish(browserRun, { outcome: 'done' });
  }
  syncLogin(ctx);
  writeNotes(ctx.db, ctx.config, ctx.baseDir ?? process.cwd(), ctx.secrets ?? [], iso(ctx.clock.now()));
  summary.loginActive = Boolean(facts.activeOne('login_recipe', role, 'login') && facts.activeOne('logged_in_check', role, 'logged_in'))
    || Boolean(ctx.config.target.auth);
  return summary;
}

/** Verifies proposals (login first, so the rest can sign in) and activates those that pass. */
export async function verifyAndActivate(ctx: JobContext, facts: Facts, role: string, accountId: string, proposed: FactRow[], summary: ScoutSummary): Promise<void> {
  const recipe = proposed.find((f) => f.kind === 'login_recipe');
  const check = proposed.find((f) => f.kind === 'logged_in_check');
  if (recipe || check) {
    const rec = recipe ? parseFactValue<Recipe>(recipe) : (() => { const a = facts.activeOne('login_recipe', role, 'login'); return a ? parseFactValue<Recipe>(a) : null; })();
    const selFact = check ?? facts.activeOne('logged_in_check', role, 'logged_in');
    const sel = selFact ? parseFactValue<{ selector: string }>(selFact).selector : null;
    const v: Verification = rec && sel ? await verifyLogin(ctx, accountId, rec, sel)
      : { passed: false, detail: rec ? 'no logged-in check to verify the recipe against' : 'no login recipe to verify the check with' };
    // Where the check was seen, so auth-recipe can look there when the current page does not show it.
    if (v.passed && check && v.path) facts.amend(check.id, { ...parseFactValue<object>(check), path: v.path });
    for (const f of [recipe, check]) if (f) settle(ctx, facts, f, v, summary);
    syncLogin(ctx);   // a changed login clears the role's saved sessions...
    // ...and the verified replay's own login becomes the account's saved session, so the first job
    // after `basset init` does not send another MFA push.
    if (v.passed && v.state && sessionReuse(ctx.config)) await saveSession(ctx, accountId, { storageState: async () => v.state }, ctx.actor);
  }
  const rest = proposed.filter((f) => f.kind !== 'login_recipe' && f.kind !== 'logged_in_check');
  if (rest.length) {
    const results = await verifyEnvironmentFacts(ctx, accountId, rest);
    for (const f of rest) settle(ctx, facts, f, results.get(f.id) ?? { passed: false, detail: 'not checked' }, summary);
  }
}
