// The deterministic notification checks, each with a positive and a negative case, on messages
// shaped like the demo app's (no network, no browser).
import { describe, expect, it } from 'vitest';
import {
  assignTemplates, detectLanguage, htmlText, linksIn, parseMessage, runChecks, segments, smsSegmentInfo, type CheckInput, type NotifyMessage,
} from '../src/index.ts';

let n = 0;
const email = (template: string, text: string, o: Partial<NotifyMessage> = {}): NotifyMessage => ({
  id: `m${++n}`, channel: 'email', to: 'member@sink.test', from: 'no-reply@demo.test', subject: 'Subject', template, text,
  html: `<!doctype html><html><body><p>${text}</p></body></html>`, headers: { 'x-template': template }, links: linksIn(null, text),
  receivedAt: new Date().toISOString(), raw: '', ...o,
});
const sms = (template: string, text: string): NotifyMessage => ({ id: `s${++n}`, channel: 'sms', to: '+15005550006', from: '+15005550001',
  subject: null, template, text, html: null, headers: {}, links: [], receivedAt: new Date().toISOString(), raw: '' });

const ok = async () => ({ status: 200, finalUrl: '' });
const base = (o: Partial<CheckInput>): CheckInput => ({ expect: [], optedOut: false, account: { locale: 'en-US' }, messages: [],
  allowedHosts: ['localhost:3100'], resolveLink: ok, ...o });
const checks = async (o: Partial<CheckInput>) => (await runChecks(base(o))).map((f) => `${f.template}:${f.check}`);

const WELCOME = 'Hi {{first_name}}, welcome to Demo! Your workspace is ready.';
const INVITE = 'Morgan invited you to their Demo team. Accept: http://localhost:3100/login';
const ALERT = 'We noticed a new sign-in to your Demo account. If this was you, there is nothing to do.';

describe('notification checks', () => {
  it('missing_within_window: an expected message that never arrived; negative when it did', async () => {
    expect(await checks({ expect: [{ channel: 'email', template: 'data_export', within_s: 10 }] })).toEqual(['data_export:missing_within_window']);
    expect(await checks({ expect: [{ channel: 'email', template: 'team_invite', within_s: 10 }], messages: [email('team_invite', INVITE)] })).toEqual([]);
  });

  it('duplicate_send: two receipts for one action; negative for one', async () => {
    const e = [{ channel: 'email' as const, template: 'receipt', within_s: 10 }];
    expect(await checks({ expect: e, messages: [email('receipt', 'Thanks for your purchase'), email('receipt', 'Thanks for your purchase')] }))
      .toEqual(['receipt:duplicate_send']);
    expect(await checks({ expect: e, messages: [email('receipt', 'Thanks for your purchase')] })).toEqual([]);
  });

  it('sent_after_opt_out: a message after opting out; negative when none arrived', async () => {
    const e = [{ channel: 'email' as const, template: 'product_update', within_s: 10, marketing: true }];
    const msg = email('product_update', 'New in Demo this month.', { headers: { 'list-unsubscribe': '<http://localhost:3100/settings/notifications>' } });
    expect(await checks({ expect: e, optedOut: true, messages: [msg] })).toEqual(['product_update:sent_after_opt_out']);
    expect(await checks({ expect: e, optedOut: true, messages: [] })).toEqual([]);   // and no missing_within_window when opted out
  });

  it('raw_template_tag: {{, }}, %s, null, undefined, NaN, [object Object]; negative on clean text', async () => {
    expect(await checks({ messages: [email('welcome', WELCOME)] })).toEqual(['welcome:raw_template_tag']);
    for (const bad of ['Hello %s', 'Total: NaN', 'Name: undefined', 'Plan: null', '[object Object]', 'end }}']) {
      expect(await checks({ messages: [email('t', bad)] })).toEqual(['t:raw_template_tag']);
    }
    expect(await checks({ messages: [email('team_invite', INVITE)] })).toEqual([]);
    expect(await checks({ messages: [email('t', 'Nullable fields and nanoseconds are fine')] })).toEqual([]);
  });

  it('broken_link: non-2xx or a host outside allowed_hosts; negative when links resolve', async () => {
    const reset = email('password_reset', 'Reset: http://localhost:3100/reset-password/abc123');
    const resolve = async (u: string) => ({ status: u.includes('/reset-password/') ? 404 : 200, finalUrl: u });
    const f = await runChecks(base({ messages: [reset], resolveLink: resolve }));
    expect(f.map((x) => x.check)).toEqual(['broken_link']);
    expect(f[0]!.observed).toContain('answered 404');
    expect(await checks({ messages: [email('t', 'See https://elsewhere.example/x')] })).toEqual(['t:broken_link']);
    expect(await checks({ messages: [email('team_invite', INVITE)], resolveLink: resolve })).toEqual([]);
  });

  it('missing_unsubscribe: marketing without header or footer link; negative with either, and for transactional mail', async () => {
    const e = [{ channel: 'email' as const, template: 'newsletter', within_s: 10, marketing: true }, { channel: 'email' as const, template: 'product_update', within_s: 10, marketing: true }];
    expect(await checks({ expect: e.slice(0, 1), messages: [email('newsletter', 'The Demo newsletter: tips.')] })).toEqual(['newsletter:missing_unsubscribe']);
    const withHeader = email('product_update', 'New this month.', { headers: { 'list-unsubscribe': '<http://localhost:3100/u>' } });
    const withFooter = email('newsletter', 'Tips.', { html: '<p>Tips.</p><p><a href="http://localhost:3100/u">Unsubscribe</a></p>', links: [] });
    expect(await checks({ expect: e.slice(1), messages: [withHeader] })).toEqual([]);
    expect(await checks({ expect: e.slice(0, 1), messages: [withFooter] })).toEqual([]);
    expect(await checks({ messages: [email('receipt', 'Thanks for your purchase of extra storage.')] })).toEqual([]);
  });

  it('wrong_locale: English text for a fr-FR account; negative for en-US and for French text', async () => {
    expect(detectLanguage(ALERT)).toBe('eng');
    expect(await checks({ account: { locale: 'fr-FR' }, messages: [email('login_alert', ALERT)] })).toEqual(['login_alert:wrong_locale']);
    expect(await checks({ account: { locale: 'en-US' }, messages: [email('login_alert', ALERT)] })).toEqual([]);
    const fr = 'Nous avons remarqué une nouvelle connexion à votre compte Demo. Si c’était vous, vous n’avez rien à faire.';
    expect(await checks({ account: { locale: 'fr-FR' }, messages: [email('login_alert', fr)] })).toEqual([]);
    expect(detectLanguage('Code 1234')).toBeNull();               // too short: never a finding
  });

  it('sms_segments: an emoji forcing UCS-2 and an extra segment; negative for GSM-7 text', async () => {
    const verify = '✅ Your Demo verification code is 482913. It expires in 10 minutes. Do not share it.';
    expect(smsSegmentInfo(verify)).toMatchObject({ encoding: 'ucs2', segments: 2, gsm7Segments: 1, offending: ['✅'] });
    expect(await checks({ messages: [sms('phone_verify', verify)] })).toEqual(['phone_verify:sms_segments']);
    expect(await checks({ messages: [sms('login_code', 'Your Demo login code is 731905. It expires in 10 minutes.')] })).toEqual([]);
    expect(segments('a'.repeat(160))).toBe(1);
    expect(segments('a'.repeat(161))).toBe(2);
    expect(segments('€'.repeat(80))).toBe(1);                      // extension characters count twice
    expect(segments('€'.repeat(81))).toBe(2);
  });
});

describe('message parsing', () => {
  it('parses MIME, lower-cases headers, reads the template header and links', async () => {
    const raw = ['From: Demo <no-reply@demo.test>', 'To: member@sink.test', 'Subject: Reset your Demo password', 'X-Template: password_reset',
      'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="b"', '', '--b', 'Content-Type: text/plain', '',
      'Reset: http://localhost:3100/reset-password/abc', '--b', 'Content-Type: text/html', '',
      '<p><a href="http://localhost:3100/reset-password/abc">Reset &amp; go</a></p>', '--b--', ''].join('\r\n');
    const m = await parseMessage({ id: 'x', channel: 'email', to: 'member@sink.test', from: null, subject: null, receivedAt: new Date().toISOString(), raw });
    expect(m).toMatchObject({ template: 'password_reset', subject: 'Reset your Demo password', links: ['http://localhost:3100/reset-password/abc'] });
    expect(m.headers['x-template']).toBe('password_reset');
    expect(htmlText(m.html!)).toBe('Reset & go');
  });

  it('SMS: JSON body; template from the flow when it expects exactly one on that channel', async () => {
    const m = await parseMessage({ id: 's', channel: 'sms', to: '+15005550006', from: null, subject: null, receivedAt: '', raw: JSON.stringify({ body: 'Hi', from: '+1' }) });
    expect(m).toMatchObject({ text: 'Hi', from: '+1', template: null });
    expect(assignTemplates([m], [{ channel: 'sms', template: 'login_code' }])[0]!.template).toBe('login_code');
    expect(assignTemplates([m], [{ channel: 'sms', template: 'a' }, { channel: 'sms', template: 'b' }])[0]!.template).toBeNull();
  });
});
