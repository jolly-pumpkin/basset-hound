// Outbound email and SMS. Every message lands in the in-memory outbox (read by the demo's
// own tests); with SMTP_URL set, email also goes to that SMTP server (Mailpit in the demo),
// and with SMS_WEBHOOK_URL set, SMS is POSTed there as JSON {to, from, body}.
//
// Several templates contain PLANTED BUGS on purpose (see expected.yaml). Do not fix them.
import nodemailer, { type Transporter } from 'nodemailer';
import { nextId, store, type Outbound } from './store';
import type { DemoUser } from './users';

const FROM = 'Demo <no-reply@demo.test>';
const SMS_FROM = '+15005550001';
export const BASE_URL = process.env.DEMO_BASE_URL ?? 'http://localhost:3100';

let transport: Transporter | null | undefined;
function smtp(): Transporter | null {
  if (transport === undefined) transport = process.env.SMTP_URL ? nodemailer.createTransport(process.env.SMTP_URL) : null;
  return transport;
}

async function email(to: string, template: string, subject: string, text: string, html: string,
  headers: Record<string, string> = {}): Promise<Outbound> {
  const msg: Outbound = { id: nextId('msg'), channel: 'email', to, from: FROM, subject, template, text, html,
    headers: { 'X-Template': template, ...headers }, at: new Date().toISOString() };
  store().outbox.push(msg);
  const t = smtp();
  if (t) await t.sendMail({ from: FROM, to, subject, text, html, headers: msg.headers });
  return msg;
}

async function sms(to: string, template: string, body: string): Promise<Outbound> {
  const msg: Outbound = { id: nextId('sms'), channel: 'sms', to, from: SMS_FROM, subject: null, template, text: body,
    html: null, headers: { 'X-Template': template }, at: new Date().toISOString() };
  store().outbox.push(msg);
  if (process.env.SMS_WEBHOOK_URL) {
    // A provider outage (no listener) does not fail the request; the outbox still has the message.
    await fetch(process.env.SMS_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to, from: SMS_FROM, body }) }).catch(() => undefined);
  }
  return msg;
}

const wrap = (body: string, footer = '') =>
  `<!doctype html><html><body style="font-family:sans-serif"><div>${body}</div>${footer}</body></html>`;

const unsubscribeFooter = (u: DemoUser) =>
  `<p style="font-size:12px"><a href="${BASE_URL}/settings/notifications?unsubscribe=${u.id}">Unsubscribe</a></p>`;
const unsubscribeHeaders = (u: DemoUser) => ({
  'List-Unsubscribe': `<${BASE_URL}/settings/notifications?unsubscribe=${u.id}>`,
  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
});

// PLANTED BUG raw_template_tag: the first-name placeholder is never substituted.
export function sendWelcome(u: DemoUser) {
  const text = 'Hi {{first_name}}, welcome to Demo! Your workspace is ready.';
  return email(u.email, 'welcome', 'Welcome to Demo', text, wrap(`<p>${text}</p>`));
}

// Clean transactional email (negative case for raw_template_tag and broken_link).
export function sendTeamInvite(inviter: DemoUser, to: string) {
  const text = `${inviter.firstName} invited you to their Demo team. Accept: ${BASE_URL}/login`;
  return email(to, 'team_invite', `${inviter.firstName} invited you to Demo`, text,
    wrap(`<p>${inviter.firstName} invited you to their Demo team.</p><p><a href="${BASE_URL}/login">Accept invite</a></p>`));
}

// PLANTED BUG duplicate_send: the receipt is sent twice for one purchase.
export async function sendReceipt(u: DemoUser, item: string, amount: string) {
  const text = `Thanks for your purchase of ${item} (${amount}).`;
  const first = await email(u.email, 'receipt', `Your receipt for ${item}`, text, wrap(`<p>${text}</p>`));
  await email(u.email, 'receipt', `Your receipt for ${item}`, text, wrap(`<p>${text}</p>`));
  return first;
}

// PLANTED BUG sent_after_opt_out: ignores the unsubscribe list. (Headers and footer are correct.)
export function sendProductUpdate(u: DemoUser) {
  const text = 'New in Demo this month: saved filters and faster exports.';
  return email(u.email, 'product_update', 'What is new in Demo', text, wrap(`<p>${text}</p>`, unsubscribeFooter(u)),
    unsubscribeHeaders(u));
}

// PLANTED BUG missing_unsubscribe: marketing email with no List-Unsubscribe header or footer link.
export function sendNewsletter(u: DemoUser) {
  const text = 'The Demo newsletter: tips for getting more from your team workspace.';
  return email(u.email, 'newsletter', 'The Demo newsletter', text, wrap(`<p>${text}</p>`));
}

// PLANTED BUG broken_link: links to /reset-password/<token>; the real page is /reset/<token>.
export function sendPasswordReset(u: DemoUser, token: string) {
  const link = `${BASE_URL}/reset-password/${token}`;
  const text = `Reset your Demo password: ${link}`;
  return email(u.email, 'password_reset', 'Reset your Demo password', text,
    wrap(`<p><a href="${link}">Reset your password</a></p>`));
}

// PLANTED BUG wrong_locale: always English, even for accounts set to fr-FR.
// (For en-US accounts it is the negative case.)
export function sendLoginAlert(u: DemoUser) {
  const text = 'We noticed a new sign-in to your Demo account. If this was you, there is nothing to do.';
  return email(u.email, 'login_alert', 'New sign-in to your account', text, wrap(`<p>${text}</p>`));
}

// PLANTED BUG sms_segments: the emoji forces UCS-2, so this 2-segment SMS would fit in 1 as GSM-7.
export function sendVerificationSms(u: DemoUser) {
  return sms(u.phone ?? '', 'phone_verify',
    '✅ Your Demo verification code is 482913. It expires in 10 minutes. Do not share it.');
}

// Clean SMS (negative case for sms_segments): GSM-7 only, one segment.
export function sendLoginCodeSms(u: DemoUser) {
  return sms(u.phone ?? '', 'login_code', 'Your Demo login code is 731905. It expires in 10 minutes.');
}

// PLANTED BUG missing_within_window: the export is "queued" but the email is never sent.
export async function sendDataExport(_u: DemoUser): Promise<{ id: string }> {
  return { id: nextId('export') };
}

export function isUnsubscribed(u: DemoUser): boolean {
  return store().unsubscribed.has(u.id);
}
