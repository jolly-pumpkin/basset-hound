// M5 against fixtures/demo-app with Mailpit (runs when BASSET_DEMO_URL and BASSET_MAILPIT_URL are
// set; CI's browser job starts the demo with SMTP_URL pointing at Mailpit and SMS_WEBHOOK_URL at
// Basset's SMS webhook). Every deterministic check finds its planted bug and passes its negative
// cases; HTML is rendered at three views; crawl_notify findings must quote the message.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { doneEnvelope, HarnessRegistry } from '@basset/harness';
import type { HarnessAdapter, HarnessResult, JobSpec } from '@basset/plugin-api';
import { parse } from 'yaml';
import { readFileSync } from 'node:fs';
import { createContext, crawlNotifyHandler, parseConfig, stopSmsWebhook, type CoreContext } from '../src/index.ts';
import { EXPECTED_PATH } from './demo-helpers.ts';
import { silentLog } from './helpers.ts';

const DEMO = process.env.BASSET_DEMO_URL ?? '';
const MAILPIT = process.env.BASSET_MAILPIT_URL ?? '';

interface Expected {
  planted: { id: string; surface: string; route: string; template?: string; kind: string; account: string; fingerprint: string }[];
  negatives: { template: string; account?: string; checks: string[] }[];
}
const expected = parse(readFileSync(EXPECTED_PATH, 'utf8')) as Expected;

const click = (name: string) => ({ action: 'click' as const, target: `role=button[name="${name}"]` });
export const DEMO_FLOWS = [
  { id: 'welcome', via: 'ui', task: 'Resend the welcome email', start: '/settings/account', steps: [click('Resend welcome email')],
    expect: [{ channel: 'email', template: 'welcome', within_s: 10 }] },
  { id: 'login-alert', via: 'ui', task: 'Send a test sign-in alert', start: '/settings/account', steps: [click('Send a test sign-in alert')],
    expect: [{ channel: 'email', template: 'login_alert', within_s: 10 }] },
  { id: 'login-alert-fr', via: 'ui', account: 'admin', task: 'Send a test sign-in alert', start: '/settings/account', steps: [click('Send a test sign-in alert')],
    expect: [{ channel: 'email', template: 'login_alert', within_s: 10 }] },
  { id: 'data-export', via: 'ui', task: 'Request a data export', start: '/settings/account', steps: [click('Send me a data export')],
    expect: [{ channel: 'email', template: 'data_export', within_s: 10 }] },
  { id: 'receipt', via: 'ui', task: 'Buy extra storage', start: '/billing', steps: [click('Add 50 GB storage ($4.00)')],
    expect: [{ channel: 'email', template: 'receipt', within_s: 10 }] },
  { id: 'product-update-opted-out', via: 'ui', task: 'Ask for the product update after unsubscribing', start: '/settings/notifications',
    opt_out_first: true, steps: [click('Send me the latest product update')], expect: [{ channel: 'email', template: 'product_update', within_s: 10, marketing: true }] },
  { id: 'newsletter', via: 'ui', task: 'Ask for the newsletter', start: '/settings/notifications', steps: [click('Send me the newsletter')],
    expect: [{ channel: 'email', template: 'newsletter', within_s: 10, marketing: true }] },
  { id: 'password-reset', via: 'ui', task: 'Request a password reset', start: '/forgot-password',
    steps: [{ action: 'type', target: '#email', value: '{{account.email}}' }, click('Send reset link')], expect: [{ channel: 'email', template: 'password_reset', within_s: 10 }] },
  { id: 'team-invite', via: 'ui', task: 'Invite a teammate', start: '/team',
    steps: [{ action: 'type', target: "role=textbox[name=\"Teammate's email\"]", value: '{{account.email}}' }, click('Send invite')],
    expect: [{ channel: 'email', template: 'team_invite', within_s: 10 }] },
  { id: 'phone-verify', via: 'ui', task: 'Verify the phone number', start: '/settings/phone', steps: [click('Verify this number')],
    expect: [{ channel: 'sms', template: 'phone_verify', within_s: 10 }] },
  { id: 'login-code', via: 'ui', task: 'Text me a login code', start: '/settings/phone', steps: [click('Text me a login code')],
    expect: [{ channel: 'sms', template: 'login_code', within_s: 10 }] },
];

/** crawl_notify stand-in: on the welcome email, one finding quoting the message and one quoting words that are not in it. */
function scriptedNotify(): HarnessAdapter {
  return {
    name: 'scripted',
    capabilities: async () => ({ headless: true, mcp: true, schemaFlag: 'enforced', reportsCost: false, resume: false, attach: false }),
    health: async () => ({ ok: true }),
    async run(spec: JobSpec): Promise<HarnessResult> {
      const msg = /<message channel="(email|sms)" id="([^"]+)">/.exec(spec.input)!;
      const renders = /<renders>([^<]*)<\/renders>/.exec(spec.input)?.[1]?.split(', ').filter((x) => /^\w+$/.test(x)) ?? [];
      const body = /<text_body>([^<]*)<\/text_body>/.exec(spec.input)?.[1] ?? '';
      const findings = /welcome to Demo/.test(body) ? [
        { kind: 'personalization', title: 'Greeting shows a placeholder', quote: body.split(',')[0]!, severity: 'minor', confidence: 0.9, evidence_ids: [msg[2]!, ...renders.slice(0, 1)] },
        { kind: 'tone_mismatch', title: 'Made-up quote', quote: 'Dear valued customer', severity: 'trivial', confidence: 0.4, evidence_ids: [msg[2]!] },
      ] : [];
      return { envelope: { ...doneEnvelope(spec), outcome: findings.length ? 'done' : 'nothing_found', result: { expected_message: 'a message', findings } },
        rawFinalMessage: '', transcriptPath: '', exit: 'ok', usage: { wallMs: 1 } };
    },
  };
}

describe.skipIf(!DEMO || !MAILPIT)('M5 against the demo app and Mailpit', () => {
  let ctx: CoreContext;
  const dir = mkdtempSync(join(tmpdir(), 'basset-m5-'));
  let jobId = '';

  beforeAll(async () => {
    const config = parseConfig({
      version: 1, name: 'm5', db: join(dir, 'basset.db'),
      target: {
        base_url: DEMO, allowed_hosts: [new URL(DEMO).host], auth: { plugin: 'auth-form-login', options: { login_path: '/login' } },
        accounts: [
          { id: 'member', role: 'member', username: 'member@sink.test', password: '${P1}', email: 'member@sink.test', phone: '+15005550006', locale: 'en-US' },
          { id: 'admin', role: 'admin', username: 'admin@sink.test', password: '${P2}', email: 'admin@sink.test', locale: 'fr-FR' },
        ],
      },
      notifications: {
        enabled: true, sink: { email: 'sink-mailpit', sms: 'sink-sms-webhook' }, sink_options: { 'sink-mailpit': { url: MAILPIT } },
        sms_webhook: { host: '127.0.0.1', port: 4318 }, settle_s: 2,
        sink_allowlist: { email_domains: ['sink.test'], phone_numbers: ['+15005550006'] },
        opt_out: {
          steps: [{ action: 'navigate', target: '/settings/notifications' }, { action: 'uncheck', target: 'role=checkbox[name="Email me product updates"]' }],
          undo_steps: [{ action: 'navigate', target: '/settings/notifications' }, { action: 'check', target: 'role=checkbox[name="Email me product updates"]' }],
        },
        flows: DEMO_FLOWS,
      },
      harness: { default: 'scripted' },
      evidence: { plugin: 'evidence-local', options: { dir: join(dir, 'evidence') } },
    }, { P1: 'demo-member', P2: 'demo-admin' }).config;
    ctx = createContext(config, { runner: 'local', log: process.env.M5_LOG ? undefined : silentLog(), harnesses: new HarnessRegistry().register(scriptedNotify()), baseDir: dir });
    await fetch(new URL('/api/test/outbox', DEMO), { method: 'DELETE' });
    const { job } = ctx.queue.enqueue({ kind: 'crawl.notify', createdBy: 'test' });
    jobId = job.id;
    const r = await crawlNotifyHandler.handle(job, { ...ctx, job, params: {}, actor: `job:${job.id}`, signal: new AbortController().signal });
    if (process.env.M5_LOG) console.log(r);
  }, 600_000);
  afterAll(async () => { await stopSmsWebhook(); await ctx?.mcp?.close(); ctx?.db.close(); });

  const findings = () => ctx.db.all<{ kind: string; source: string; surface: string; fingerprint: string; title: string; observed: string; evidence_ids: string; run_id: string }>(
    'SELECT f.* FROM findings f JOIN runs r ON r.id = f.run_id WHERE r.job_id = :j', { j: jobId });

  it('every deterministic check finds its planted bug, with the expected fingerprint', () => {
    const fps = new Set(findings().filter((f) => f.source === 'signal').map((f) => f.fingerprint));
    const notify = expected.planted.filter((p) => p.surface !== 'ui');
    expect(notify.map((p) => p.kind).sort()).toEqual(['broken_link', 'duplicate_send', 'missing_unsubscribe', 'missing_within_window', 'raw_template_tag',
      'sent_after_opt_out', 'sms_segments', 'wrong_locale']);
    for (const p of notify) expect(fps.has(p.fingerprint), `${p.id} (${p.kind}) not found`).toBe(true);
  });

  it('no check fires on its negative cases, and nothing fires that is not planted', () => {
    const planted = new Set(expected.planted.map((p) => p.fingerprint));
    const extra = findings().filter((f) => f.source === 'signal' && !planted.has(f.fingerprint));
    expect(extra.map((f) => `${f.kind}: ${f.title}`)).toEqual([]);
    // Negatives are checked per flow (a fingerprint does not name the account: login_alert is planted for admin, negative for member).
    const mode = (runId: string) => ctx.db.repos.runs.get(runId)!.mode;
    for (const n of expected.negatives) {
      const flows = DEMO_FLOWS.filter((f) => f.expect.some((e) => e.template === n.template) && (f.account ?? 'member') === (n.account ?? (f.account ?? 'member')));
      expect(flows.length, `no demo flow for negative ${n.template}`).toBeGreaterThan(0);
      for (const f of flows) {
        const hits = findings().filter((x) => x.source === 'signal' && mode(x.run_id) === f.id && n.checks.includes(x.kind));
        expect(hits.map((h) => `${f.id}: ${h.kind}`)).toEqual([]);
      }
    }
  });

  it('renders each HTML message at 1280 px, 375 px and dark mode', () => {
    const renders = ctx.db.all<{ caption: string }>("SELECT caption FROM evidence WHERE kind = 'render'");
    expect(renders.some((r) => /welcome at desktop 1280 px/.test(r.caption))).toBe(true);
    for (const view of ['desktop 1280 px', '375 px', 'dark mode']) expect(renders.filter((r) => r.caption.endsWith(view)).length).toBeGreaterThanOrEqual(8);
  });

  it('crawl_notify findings must quote the message: the real quote is kept, the made-up one dropped', () => {
    const ai = findings().filter((f) => f.source === 'ai');
    expect(ai.map((f) => f.kind)).toEqual(['personalization']);
    expect(ai[0]!.observed).toBe('"Hi {{first_name}}"');
    const dropped = ctx.db.repos.audit.list({ limit: 1000 }).filter((a) => a.action === 'finding.dropped');
    expect(dropped.some((a) => /the quote is not in the message/.test(a.detail ?? ''))).toBe(true);
  });

  it('captured messages are stored with raw evidence; SMS came through the webhook', () => {
    const msgs = ctx.db.all<{ channel: string; sink: string }>("SELECT channel, sink FROM messages WHERE run_id IS NOT NULL");
    expect(msgs.filter((m) => m.channel === 'sms').every((m) => m.sink === 'sink-sms-webhook')).toBe(true);
    expect(msgs.filter((m) => m.channel === 'sms')).toHaveLength(2);
    expect(msgs.filter((m) => m.channel === 'email' && m.sink === 'sink-mailpit').length).toBeGreaterThanOrEqual(9);
  });
});
