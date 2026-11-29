// crawl.notify (technical design, "Job handlers" and "Notifications"; design addenda 14 to 17).
// Before any trigger, every recipient of every flow must match notifications.sink_allowlist, or
// the job refuses with REAL_RECIPIENT without acting. Then, for each flow: clear the sink for the
// account, opt the account out first when the flow says so, trigger through the UI (the flow's
// recorded steps, replayed through the Guard) or the EventTrigger plugin, wait up to within_s,
// store the messages, run the deterministic checks, render each HTML part at 1280 px, 375 px and
// dark mode, and run crawl_notify on each message. An AI finding must quote words that are in the
// message and cite evidence this run produced, or the core drops it.
import { runStep, renderMessageHtml, type Step } from '@basset/browser';
import type { CapturedMessage, EventTrigger, MessageSink, TestAccount } from '@basset/plugin-api';
import { assignTemplates, htmlText, parseMessage, runChecks, smsSegmentInfo, decodeEntities, type CheckFinding, type NotifyMessage } from '@basset/notify';
import type { CrawlNotifyResult } from '@basset/prompts';
import { readTemplate, stripAnnotations } from '@basset/prompts';
import { runRole } from '../agent.ts';
import { accountFor, evidenceWriter, openBrowserJob, pluginsFor, type BrowserJob } from '../browser.ts';
import { esc } from '../classify/inputs.ts';
import { iso } from '../clock.ts';
import type { BassetConfig } from '../config/schema.ts';
import { fingerprint, messageSignature } from '../fingerprint.ts';
import { templatePath } from '../routes.ts';
import { ensureSmsWebhook } from '../notify-runtime.ts';
import { SMS_SINK, SmsWebhookSink } from '../sms-webhook.ts';
import { deploymentSlots } from '../prompts.ts';
import { notesFor } from '../scout/notes.ts';
import type { CoreContext, JobContext, JobHandler } from './types.ts';
import { JobFailure } from './types.ts';

type Flow = BassetConfig['notifications']['flows'][number];
type FlowStep = NonNullable<Flow['steps']>[number];

const POLL_MS = 500;

/** Recipients of a flow and whether each is a test sink. */
export function recipientProblems(config: BassetConfig, flows: Flow[]): string[] {
  const al = config.notifications.sink_allowlist;
  const out: string[] = [];
  for (const f of flows) {
    const a = config.target.accounts.find((x) => x.id === (f.account ?? config.target.accounts[0]?.id));
    if (!a) { out.push(`flow ${f.id}: no account '${f.account}'`); continue; }
    for (const ch of new Set(f.expect.map((e) => e.channel))) {
      if (ch === 'email') {
        const domain = a.email?.split('@')[1]?.toLowerCase();
        if (!a.email || !domain || !al.email_domains.map((d) => d.toLowerCase()).includes(domain)) {
          out.push(`flow ${f.id}: ${a.email ?? `account ${a.id} has no email`} is not a sink address (email_domains: ${al.email_domains.join(', ') || 'none'})`);
        }
      } else {
        const p = (a.phone ?? '').replace(/[^\d+]/g, '');
        if (!p || !al.phone_numbers.map((x) => x.replace(/[^\d+]/g, '')).includes(p)) {
          out.push(`flow ${f.id}: ${a.phone ?? `account ${a.id} has no phone`} is not a sink number`);
        }
      }
    }
  }
  return out;
}

export function addressOf(a: TestAccount, channel: 'email' | 'sms'): string {
  return channel === 'email' ? a.email! : a.phone!.replace(/[^\d+]/g, '');
}

/** Placeholders in flow step values: {{account.email}}, {{account.phone}}, {{account.id}} (never secrets). */
export function fillStep(s: FlowStep, a: TestAccount): FlowStep {
  const v = s.value?.replace(/\{\{account\.(email|phone|id)\}\}/g, (_m, k: 'email' | 'phone' | 'id') => String(a[k] ?? ''));
  return { ...s, value: v };
}

export async function runSteps(bj: BrowserJob, steps: FlowStep[], a: TestAccount): Promise<void> {
  let n = 0;
  for (const raw of steps) {
    const s = fillStep(raw, a);
    if (s.action === 'check' || s.action === 'uncheck') {
      const loc = await bj.guard.checkElement(bj.job.page, s.action, s.target!);
      if (s.action === 'check') await loc.check({ timeout: 10_000 }); else await loc.uncheck({ timeout: 10_000 });
      await bj.hub.settle();
      continue;
    }
    const step: Step = { n: ++n, action: s.action, target: s.target, value: s.value, url: bj.job.page.url(), at: iso() };
    await runStep(bj.session, bj.hub, step);
  }
}

export interface NotifySinks { email: MessageSink | null; sms: MessageSink | null; emailId: string | null; smsId: string | null }

export async function notifySinks(ctx: CoreContext): Promise<NotifySinks> {
  const n = ctx.config.notifications;
  const plugins = await pluginsFor(ctx);
  const store = await plugins.create('evidence', ctx.config.evidence.plugin, ctx.config.evidence.options);
  const make = async (id: string | null): Promise<MessageSink | null> => {
    if (!id) return null;
    if (id === SMS_SINK) return new SmsWebhookSink(ctx.db, store);
    return await plugins.create('messageSink', id, n.sink_options[id] ?? {}) as MessageSink;
  };
  return { email: await make(n.sink.email), sms: await make(n.sink.sms), emailId: n.sink.email, smsId: n.sink.sms };
}

/** Normalized for quote matching: entities decoded, quotes straightened, whitespace collapsed. */
export function normQuote(s: string): string {
  return decodeEntities(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
}

export function quoteInMessage(quote: string, m: NotifyMessage): boolean {
  const q = normQuote(quote);
  if (!q) return false;
  const hay = normQuote([m.subject ?? '', m.text, m.html ? htmlText(m.html) : '', ...Object.values(m.headers)].join('\n'));
  return hay.includes(q);
}

/** The crawl_notify <inputs> block, from crawl_notify.md's own tags (channel attribute set, segments only for SMS). */
export function notifyInput(slots: Record<string, string>, channel: 'email' | 'sms'): string {
  const tpl = stripAnnotations(readTemplate('crawl_notify'));
  const block = tpl.match(/<inputs>[\s\S]*?<\/inputs>/)?.[0];
  if (!block || !block.includes('channel="email|sms"')) throw new Error('prompts/crawl_notify.md <inputs> no longer has the <message channel="email|sms"> line');
  let out = block.replace('channel="email|sms"', `channel="${channel}"`);
  if (channel === 'email') out = out.replace(/^.*<sms_segments [^\n]*\n/m, '');
  return out.replace(/\{\{([^{}]+)\}\}/g, (m, name: string) => (name in slots ? slots[name]! : m));
}

/** Resolves a link without cookies, following redirects (broken_link). */
export async function resolveLink(url: string): Promise<{ status: number | null; finalUrl: string }> {
  try {
    let r = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(10_000) });
    if (r.status === 405 || r.status === 501) r = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10_000) });
    return { status: r.status, finalUrl: r.url || url };
  } catch { return { status: null, finalUrl: url }; }
}

export const crawlNotifyHandler: JobHandler = {
  kind: 'crawl.notify',
  role: 'crawl_notify',
  implemented: true,
  timeoutMs: (ctx) => Math.max(10 * 60_000, ctx.config.notifications.flows.reduce((s, f) =>
    s + (Math.max(0, ...f.expect.map((e) => e.within_s)) + ctx.config.notifications.settle_s) * 1000 + 60_000
      + f.expect.length * 2 * (ctx.config.harness.timeout_s.crawl_notify ?? 300) * 1000, 0)),
  async handle(job, ctx) {
    const n = ctx.config.notifications;
    if (!n.enabled) return { outcome: 'nothing_found', summary: 'notifications are disabled' };
    const p = ctx.params as { flow?: string };
    const flows = n.flows.filter((f) => !p.flow || f.id === p.flow);
    if (!flows.length) return { outcome: 'nothing_found', summary: p.flow ? `no flow '${p.flow}'` : 'no notification flows configured' };
    // Recipient allowlist, before any trigger.
    const problems = recipientProblems(ctx.config, flows);
    if (problems.length) {
      ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'notify.refused', subject: 'REAL_RECIPIENT', detail: { problems } });
      return { outcome: 'refused', summary: `REAL_RECIPIENT: ${problems.join('; ')}` };
    }
    const sinks = await notifySinks(ctx);
    if (sinks.smsId === SMS_SINK && flows.some((f) => f.expect.some((e) => e.channel === 'sms'))) await ensureSmsWebhook(ctx);
    const jobStart = iso();
    let findings = 0; let messages = 0;
    for (const flow of flows) {
      if (ctx.signal.aborted) break;
      // A role whose login the scout could not re-learn is paused (scout.refresh).
      if (ctx.controls.accountRolePaused(accountFor(ctx, flow.account).role)) continue;
      const r = await runFlow(ctx, flow, sinks, jobStart);
      findings += r.findings; messages += r.messages;
    }
    return { outcome: findings ? 'done' : 'nothing_found', summary: `${flows.length} flow(s): ${messages} message(s), ${findings} finding(s)` };
  },
};

interface Captured { msg: NotifyMessage; evidenceId: string; dbId: string }

export interface FlowOutcome {
  findings: number;
  messages: number;
  /** Fingerprints of the deterministic checks that failed (classify replays compare these). */
  fingerprints: string[];
  /** Evidence written: messages, check results, renders. */
  evidenceIds: string[];
  /** Message texts, for the confirm judge on AI notification findings. */
  texts: string[];
}

/**
 * Runs one flow. With store: false and ai: false (classify replays) it triggers, captures and
 * checks, writing evidence on `runId`, but stores no findings and calls no model.
 */
export async function runFlow(ctx: JobContext, flow: Flow, sinks: NotifySinks, jobStart: string,
  opts: { store?: boolean; ai?: boolean; runId?: string } = {}): Promise<FlowOutcome> {
  const store = opts.store ?? true;
  const ai = opts.ai ?? true;
  const fingerprints: string[] = [];
  const written: string[] = [];
  const n = ctx.config.notifications;
  const account = accountFor(ctx, flow.account);
  const route = templatePath(flow.start ?? flow.steps?.find((s) => s.action === 'navigate')?.target ?? '/');
  const routeRow = ctx.db.repos.routes.byTemplate(route) ?? ctx.db.repos.routes.upsert({ template: route, source: 'crawl' }).route;
  const runId = opts.runId ?? ctx.db.repos.runs.start({ jobId: ctx.job.id, role: 'crawl.notify.flow', mode: flow.id });
  const channels = [...new Set(flow.expect.map((e) => e.channel))];
  const sinkFor = (ch: 'email' | 'sms') => (ch === 'email' ? sinks.email : sinks.sms);
  for (const ch of channels) if (!sinkFor(ch)) throw new JobFailure(`flow ${flow.id} expects ${ch} but notifications.sink.${ch} is not set`);
  let bj: BrowserJob | null = null;
  let found = 0;
  try {
    bj = await openBrowserJob(ctx, { runId, actor: ctx.actor, accountId: account.id, record: false });
    for (const ch of channels) await sinkFor(ch)!.clear?.(addressOf(account, ch));
    if (flow.opt_out_first) {
      if (!n.opt_out) throw new JobFailure(`flow ${flow.id} has opt_out_first but notifications.opt_out is not configured`);
      await runSteps(bj, n.opt_out.steps, account);
    }
    const t0 = new Date();
    const what = flow.via === 'trigger' ? `Triggered "${flow.task}" through the ${n.trigger.plugin} event trigger at ${iso(t0)}` : `${flow.task} at ${iso(t0)}`;
    try {
      if (flow.via === 'trigger') {
        if (!n.trigger.plugin) throw new JobFailure(`flow ${flow.id} is via: trigger but notifications.trigger.plugin is not set`);
        const trig = await (await pluginsFor(ctx)).create('eventTrigger', n.trigger.plugin, n.trigger.options) as EventTrigger;
        await trig.fire(flow.id, account, flow.params);
      } else {
        const steps = flow.steps ?? [];
        const lead: FlowStep[] = flow.start && steps[0]?.action !== 'navigate' ? [{ action: 'navigate', target: flow.start }] : [];
        await runSteps(bj, [...lead, ...steps], account);
      }
    } catch (e) {
      if (e instanceof JobFailure) throw e;
      throw new JobFailure(`flow ${flow.id}: trigger failed: ${(e as Error).message}`);
    }

    // Wait: until every expected template has arrived and nothing new came for settle_s, or within_s.
    const deadline = t0.getTime() + Math.max(...flow.expect.map((e) => e.within_s)) * 1000;
    const settleMs = n.settle_s * 1000;
    let summaries: CapturedMessage[] = [];
    let lastNew = Date.now();
    for (;;) {
      const now: CapturedMessage[] = [];
      for (const ch of channels) now.push(...await sinkFor(ch)!.list({ to: addressOf(account, ch), since: new Date(t0.getTime() - 2000), channel: ch }));
      if (now.length !== summaries.length) lastNew = Date.now();
      summaries = now;
      const parsedTemplates = await Promise.all(summaries.map(async (s) => (await parseMessage(await sinkFor(s.channel)!.get(s.id), n.template_header))));
      const tpl = assignTemplates(parsedTemplates, flow.expect);
      const allSeen = flow.expect.every((e) => tpl.some((m) => m.template === e.template && m.channel === e.channel));
      if (allSeen && Date.now() - lastNew >= settleMs) break;
      if (Date.now() >= deadline && Date.now() - lastNew >= Math.min(settleMs, 2000)) break;
      if (ctx.signal.aborted) break;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }

    // Store every captured message (raw as evidence, a `messages` row) and parse it.
    const baseWriter = evidenceWriter(ctx, await (await pluginsFor(ctx)).create('evidence', ctx.config.evidence.plugin, ctx.config.evidence.options), runId);
    const evidence = { save: async (e: Parameters<typeof baseWriter.save>[0]) => { const id = await baseWriter.save(e); written.push(id); return id; } };
    const captured: Captured[] = [];
    for (const s of summaries) {
      const full = await sinkFor(s.channel)!.get(s.id);
      const evidenceId = await evidence.save({ kind: 'message', name: s.channel === 'email' ? `message-${s.id}.eml` : `sms-${s.id}.json`,
        mime: s.channel === 'email' ? 'message/rfc822' : 'application/json', data: full.raw, caption: `${s.channel} to ${full.to}: ${full.subject ?? ''}`.trim() });
      let dbId = s.id;
      if (s.channel === 'sms' && sinks.smsId === SMS_SINK) ctx.db.repos.messages.setRun(s.id, runId);
      else {
        const ev = ctx.db.repos.evidence.get(evidenceId)!;
        dbId = ctx.db.repos.messages.insert({ channel: s.channel, sink: (s.channel === 'email' ? sinks.emailId : sinks.smsId)!, externalId: s.id,
          to: full.to, from: full.from, subject: full.subject, receivedAt: full.receivedAt, rawUri: ev.uri, runId });
      }
      captured.push({ msg: await parseMessage(full, n.template_header), evidenceId, dbId });
    }
    const msgs = assignTemplates(captured.map((c) => c.msg), flow.expect);
    msgs.forEach((m, i) => { captured[i]!.msg = m; });
    const evOf = (id: string) => captured.find((c) => c.msg.id === id)?.evidenceId;

    // Deterministic checks.
    const checks = await runChecks({ expect: flow.expect, optedOut: Boolean(flow.opt_out_first), account: { locale: account.locale ?? 'en-US' },
      messages: msgs, allowedHosts: ctx.config.target.allowed_hosts, resolveLink });
    const checkEvidence = new Map<CheckFinding, string>();
    for (const c of checks) {
      const ev = await evidence.save({ kind: 'message', name: `check-${c.check}.json`, mime: 'application/json',
        data: JSON.stringify({ check: c.check, template: c.template, flow: flow.id, ...c.detail, messages: c.messageIds }, null, 2), caption: `check ${c.check}: ${c.title}` });
      checkEvidence.set(c, ev);
      const fp = fingerprint({ surface: c.channel, routeTemplate: route, kind: c.check, signatureType: 'template', signature: messageSignature(c.template, c.check) });
      fingerprints.push(fp);
      if (!store) continue;
      ctx.db.repos.findings.insert({
        runId, routeId: routeRow.id, surface: c.channel, source: 'signal', kind: c.check, title: c.title, expected: c.expected, observed: c.observed,
        reproSteps: [...(flow.opt_out_first ? n.opt_out?.steps ?? [] : []), ...(flow.steps ?? [])], severity: null, modelConfidence: null,
        fingerprint: fp,
        evidenceIds: [ev, ...c.messageIds.map(evOf).filter((x): x is string => !!x)],
      });
      found++;
    }

    // Renders, then crawl_notify on each message.
    const imageHosts = [...ctx.config.target.allowed_hosts, ...ctx.config.target.third_party_hosts];
    for (const c of captured) {
      const m = c.msg;
      const renders: string[] = [];
      if (m.html) {
        const r = await renderMessageHtml(bj.browser, m.html, { imageHosts });
        for (const [view, data] of [['desktop 1280 px', r.desktop], ['375 px', r.mobile], ['dark mode', r.dark]] as const) {
          renders.push(await evidence.save({ kind: 'render', name: `render-${m.id}-${view.replace(/\W+/g, '-')}.png`, mime: 'image/png', data, caption: `${m.template ?? 'message'} at ${view}` }));
        }
      }
      if (!ai) continue;
      const known = new Set([c.evidenceId, ...renders, ...checks.filter((k) => k.messageIds.includes(m.id) || !k.messageIds.length).map((k) => checkEvidence.get(k)!)]);
      const seg = m.channel === 'sms' ? smsSegmentInfo(m.text) : null;
      const checksText = checks.filter((k) => k.messageIds.includes(m.id) || (k.template === m.template && !k.messageIds.length))
        .map((k) => `${k.check} (evidence ${checkEvidence.get(k)}): ${k.observed}`).join('\n') || 'no deterministic check failed';
      const slots: Record<string, string> = {
        ...deploymentSlots(ctx.config, ctx.db),
        'notes.environment': notesFor(ctx.db, ctx.config, 'crawl_notify', account.role).text,
        job_json: esc(JSON.stringify({ job_id: ctx.job.id, flow: flow.id, account_role: account.role, sink_allowlist: n.sink_allowlist })),
        flow_name: esc(flow.id), what_the_account_did: esc(what), locale: esc(account.locale ?? 'en-US'), tz: 'UTC',
        bool: String(Boolean(flow.opt_out_first)), test_name: esc(account.id), msg_id: esc(c.evidenceId),
        headers: esc(Object.entries(m.headers).filter(([k]) => !/^(received|dkim|arc-|x-mailer|return-path)/i.test(k)).map(([k, v]) => `${k}: ${v}`).join('\n')),
        subject: esc(m.subject ?? ''), text: esc(m.text.slice(0, 8000)),
        'shot_ids for desktop, 375px, dark mode': renders.length ? renders.join(', ') : '(no HTML part)',
        'gsm7|ucs2': seg?.encoding ?? '', n: String(seg?.segments ?? ''),
        deterministic_results_with_evidence_ids: esc(checksText),
      };
      const res = await runRole(ctx, { role: 'crawl_notify', job: ctx.job, signal: ctx.signal, input: notifyInput(slots, m.channel), accountRole: account.role,
        handlers: {
          'sink.messages': (args) => {
            const a = accountFor(ctx, String(args.account));
            return [a.email, a.phone].filter((x): x is string => !!x).flatMap((addr) => ctx.db.repos.messages.list({ to: addr.replace(/[^\d+@.\w-]/g, ''), since: jobStart }))
              .map((r) => ({ id: r.id, channel: r.channel, to: r.to_addr, subject: r.subject, received_at: r.received_at }));
          },
        } });
      ctx.db.run('UPDATE runs SET mode = :mode WHERE id = :id', { id: res.runId, mode: flow.id });
      if (res.outcome === 'failed' || res.outcome === 'timeout') throw new JobFailure(`crawl_notify run ${res.runId} ended ${res.outcome}`);
      const out = res.envelope?.result as CrawlNotifyResult | null | undefined;
      for (const f of out?.findings ?? []) {
        const cited = f.evidence_ids.filter((id) => known.has(id));
        const why = !f.evidence_ids.length ? 'no evidence' : cited.length !== f.evidence_ids.length ? 'cites evidence this run did not produce'
          : !quoteInMessage(f.quote, m) ? 'the quote is not in the message' : null;
        if (why) {
          ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'finding.dropped', subject: res.runId,
            detail: { reason: why, title: f.title, kind: f.kind, quote: f.quote, evidence_ids: f.evidence_ids } });
          continue;
        }
        ctx.db.repos.findings.insert({
          runId: res.runId, routeId: routeRow.id, surface: m.channel, source: 'ai', kind: f.kind, title: f.title, expected: out?.expected_message ?? null,
          observed: `"${f.quote}"`, reproSteps: flow.steps ?? [], severity: f.severity, modelConfidence: f.confidence,
          fingerprint: fingerprint({ surface: m.channel, routeTemplate: route, kind: f.kind, signatureType: 'template', signature: messageSignature(m.template ?? 'unknown', f.kind) }),
          evidenceIds: cited,
        });
        found++;
      }
    }
    if (!opts.runId) ctx.db.repos.runs.finish(runId, { outcome: found ? 'done' : 'nothing_found' });
    return { findings: found, messages: captured.length, fingerprints, evidenceIds: written, texts: captured.map((c) => c.msg.text) };
  } catch (e) {
    if (!opts.runId) ctx.db.repos.runs.finish(runId, { outcome: 'failed' });
    throw e;
  } finally {
    if (flow.opt_out_first && n.opt_out?.undo_steps.length && bj) {
      await runSteps(bj, n.opt_out.undo_steps, account).catch((e: unknown) => ctx.log.warn({ flow: flow.id, err: (e as Error).message }, 'opt-out undo failed'));
    }
    await bj?.close();
  }
}
