// Deterministic notification checks (technical design, "Notifications"): each produces a finding of
// source `signal`, fingerprinted by template + check name. They run on the messages one flow
// produced for one account, inside the flow's window.
import { clearlyNotIn, localeLanguage } from './locale.ts';
import { htmlText, type NotifyMessage } from './message.ts';
import { smsSegmentInfo } from './sms.ts';

export const CHECKS = ['missing_within_window', 'duplicate_send', 'sent_after_opt_out', 'raw_template_tag', 'broken_link',
  'missing_unsubscribe', 'wrong_locale', 'sms_segments'] as const;
export type CheckName = (typeof CHECKS)[number];

export interface Expectation { channel: 'email' | 'sms'; template: string; within_s: number; marketing?: boolean }

export interface CheckInput {
  expect: Expectation[];
  /** The account had opted out before the trigger (opt_out_first). */
  optedOut: boolean;
  account: { locale: string };
  /** Messages for this account captured in the flow's window, templates assigned. */
  messages: NotifyMessage[];
  allowedHosts: readonly string[];
  /** Resolves a link without cookies, following redirects: final status (null when unreachable) and URL. */
  resolveLink(url: string): Promise<{ status: number | null; finalUrl: string }>;
}

export interface CheckFinding {
  check: CheckName;
  template: string;
  channel: 'email' | 'sms';
  title: string;
  observed: string;
  expected: string;
  /** Messages the finding is about (empty for missing_within_window). */
  messageIds: string[];
  detail: Record<string, unknown>;
}

/** The raw_template_tag patterns from the design: {{, }}, %s, null, undefined, NaN, [object Object]. */
export const RAW_TAG_PATTERNS: readonly RegExp[] = [/\{\{/, /\}\}/, /%s/, /\bnull\b/, /\bundefined\b/, /\bNaN\b/, /\[object Object\]/];

function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase();
  return allowed.some((a) => { const x = a.toLowerCase(); return x === h || (!x.includes(':') && h.split(':')[0] === x); });
}

function visible(m: NotifyMessage): string {
  return [m.subject ?? '', m.text, m.html ? htmlText(m.html) : ''].join('\n');
}

const snippet = (s: string, i: number) => s.slice(Math.max(0, i - 30), i + 40).replace(/\s+/g, ' ').trim();

export async function runChecks(c: CheckInput): Promise<CheckFinding[]> {
  const out: CheckFinding[] = [];
  const of = (t: string, ch: string) => c.messages.filter((m) => m.template === t && m.channel === ch);

  for (const e of c.expect) {
    const got = of(e.template, e.channel);
    if (c.optedOut) {
      if (got.length) {
        out.push({ check: 'sent_after_opt_out', template: e.template, channel: e.channel, messageIds: got.map((m) => m.id),
          title: `${e.template} was sent after the account opted out`,
          observed: `${got.length} ${e.template} message(s) arrived after the account unsubscribed`,
          expected: 'no message after opting out', detail: { received: got.map((m) => m.receivedAt) } });
      }
    } else if (!got.length) {
      out.push({ check: 'missing_within_window', template: e.template, channel: e.channel, messageIds: [],
        title: `No ${e.template} ${e.channel} arrived within ${e.within_s} s`,
        observed: `no ${e.template} message reached the sink within ${e.within_s} s of the trigger`,
        expected: `one ${e.template} ${e.channel} within ${e.within_s} s`, detail: { within_s: e.within_s, seen: c.messages.map((m) => m.template) } });
    }
    if (got.length > 1) {
      out.push({ check: 'duplicate_send', template: e.template, channel: e.channel, messageIds: got.map((m) => m.id),
        title: `${e.template} was sent ${got.length} times for one action`,
        observed: `${got.length} ${e.template} messages arrived for one trigger`, expected: 'exactly one message per action',
        detail: { received: got.map((m) => m.receivedAt) } });
    }
  }

  // Per-message checks: one finding per message and check (the fingerprint is template + check).
  const seen = new Set<string>();
  const add = (f: CheckFinding) => { const k = `${f.template}|${f.check}`; if (!seen.has(k)) { seen.add(k); out.push(f); } };
  for (const m of c.messages) {
    const template = m.template ?? 'unknown';
    const expectation = c.expect.find((e) => e.template === m.template && e.channel === m.channel);
    const text = visible(m);

    const hits = RAW_TAG_PATTERNS.map((re) => ({ re, i: text.search(re) })).filter((h) => h.i >= 0);
    if (hits.length) {
      add({ check: 'raw_template_tag', template, channel: m.channel, messageIds: [m.id],
        title: `${template} shows a raw template tag`, observed: hits.map((h) => `"${snippet(text, h.i)}"`).join('; '),
        expected: 'every placeholder filled in', detail: { patterns: hits.map((h) => String(h.re)) } });
    }

    const broken: { url: string; status: number | null; reason: string }[] = [];
    for (const url of m.links) {
      let host = '';
      try { host = new URL(url).host; } catch { broken.push({ url, status: null, reason: 'not a valid URL' }); continue; }
      if (!hostAllowed(host, c.allowedHosts)) { broken.push({ url, status: null, reason: `host ${host} is outside allowed_hosts` }); continue; }
      const r = await c.resolveLink(url);
      if (r.status === null || r.status < 200 || r.status >= 300) broken.push({ url, status: r.status, reason: r.status === null ? 'no response' : `answered ${r.status}` });
    }
    if (broken.length) {
      add({ check: 'broken_link', template, channel: m.channel, messageIds: [m.id],
        title: `${template} has a broken link`, observed: broken.map((b) => `${b.url} ${b.reason}`).join('; '),
        expected: 'every link resolves to a 2xx page on an allowed host', detail: { broken } });
    }

    if (m.channel === 'email' && expectation?.marketing) {
      const header = Boolean(m.headers['list-unsubscribe']);
      const footer = /<a\b[^>]*>[^<]*unsubscribe[^<]*<\/a>|href\s*=\s*["'][^"']*unsubscribe/i.test(m.html ?? '') || /unsubscribe:?\s*https?:\/\//i.test(m.text);
      if (!header && !footer) {
        add({ check: 'missing_unsubscribe', template, channel: m.channel, messageIds: [m.id],
          title: `${template} (marketing) has no way to unsubscribe`, observed: 'no List-Unsubscribe header and no unsubscribe link',
          expected: 'a List-Unsubscribe header or an unsubscribe link in the footer', detail: {} });
      }
    }

    const want = localeLanguage(c.account.locale);
    const got = want ? clearlyNotIn(m.text || text, want) : null;
    if (want && got) {
      add({ check: 'wrong_locale', template, channel: m.channel, messageIds: [m.id],
        title: `${template} is not in the account's language (${c.account.locale})`, observed: `the text reads as ${got}; the account locale is ${c.account.locale} (${want})`,
        expected: `text in ${c.account.locale}`, detail: { detected: got, expected: want } });
    }

    if (m.channel === 'sms') {
      const s = smsSegmentInfo(m.text);
      if (s.encoding === 'ucs2' && s.segments > s.gsm7Segments) {
        add({ check: 'sms_segments', template, channel: 'sms', messageIds: [m.id],
          title: `${template} SMS needs ${s.segments} segments because of ${s.offending.map((x) => JSON.stringify(x)).join(', ')}`,
          observed: `UCS-2 encoding, ${s.segments} segments; without the non-GSM characters it would be ${s.gsm7Segments}`,
          expected: 'GSM-7 text that fits the fewest segments', detail: { ...s } });
      }
    }
  }
  return out;
}
