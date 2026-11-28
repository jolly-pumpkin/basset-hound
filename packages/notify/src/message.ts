// Captured messages, parsed for the checks: MIME through mailparser (email), the webhook's JSON
// body (SMS). A message's template comes from the template header (notifications.template_header,
// default X-Template); a message without one is attributed to the flow's only expected template on
// its channel, when there is exactly one.
import { simpleParser } from 'mailparser';
import type { CapturedMessage } from '@basset/plugin-api';

export interface NotifyMessage {
  id: string;
  channel: 'email' | 'sms';
  to: string;
  from: string | null;
  subject: string | null;
  template: string | null;
  /** Plain text: the text part, else the HTML's text; the SMS body. */
  text: string;
  html: string | null;
  /** Header names lower-cased. */
  headers: Record<string, string>;
  /** Every http(s) link in the HTML (href) and the text. */
  links: string[];
  receivedAt: string;
  raw: string;
}

/** Visible text of an HTML part (tags dropped, entities decoded, whitespace collapsed). */
export function htmlText(html: string): string {
  return decodeEntities(html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\f\v]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

export function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') { const n = e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
    return named[e.toLowerCase()] ?? m;
  });
}

export function linksIn(html: string | null, text: string): string[] {
  const out = new Set<string>();
  for (const m of (html ?? '').matchAll(/href\s*=\s*["']([^"']+)["']/gi)) out.add(decodeEntities(m[1]!));
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')]+/g)) out.add(m[0].replace(/[.,;:]+$/, ''));
  return [...out].filter((u) => /^https?:\/\//i.test(u));
}

export async function parseMessage(m: CapturedMessage, templateHeader = 'X-Template'): Promise<NotifyMessage> {
  if (m.channel === 'sms') {
    let body = m.raw; let from = m.from;
    try { const j = JSON.parse(m.raw) as { body?: string; from?: string }; body = j.body ?? body; from = j.from ?? from; } catch { /* plain body */ }
    return { id: m.id, channel: 'sms', to: m.to, from, subject: null, template: null, text: body, html: null, headers: {}, links: linksIn(null, body),
      receivedAt: m.receivedAt, raw: m.raw };
  }
  const p = await simpleParser(m.raw);
  const headers: Record<string, string> = {};
  for (const line of p.headerLines) {
    const i = line.line.indexOf(':');
    headers[line.key.toLowerCase()] = (i >= 0 ? line.line.slice(i + 1) : '').replace(/\r?\n\s+/g, ' ').trim();
  }
  const html = typeof p.html === 'string' ? p.html : null;
  const text = (p.text ?? (html ? htmlText(html) : '')).trim();
  return {
    id: m.id, channel: 'email', to: m.to, from: m.from ?? headers.from ?? null, subject: p.subject ?? m.subject ?? null,
    template: headers[templateHeader.toLowerCase()] ?? null, text, html, headers, links: linksIn(html, text), receivedAt: m.receivedAt, raw: m.raw,
  };
}

/** Fills missing templates from the flow's expectations (the only expected template on a channel). */
export function assignTemplates(msgs: NotifyMessage[], expects: { channel: 'email' | 'sms'; template: string }[]): NotifyMessage[] {
  return msgs.map((m) => {
    if (m.template) return m;
    const only = [...new Set(expects.filter((e) => e.channel === m.channel).map((e) => e.template))];
    return only.length === 1 ? { ...m, template: only[0]! } : m;
  });
}
