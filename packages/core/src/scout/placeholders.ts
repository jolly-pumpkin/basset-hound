// Placeholders the scout writes instead of values (prompt templates doc, "Scout": "Never type, copy
// or write down a password, token, code or link value ... The browser tool substitutes the real
// values"). The MCP browser.type handler substitutes them; the recorded step keeps the placeholder.
// {{totp}} has no seed anywhere in basset.yaml, so substituting it is refused (design addendum 32).
import { parseMessage } from '@basset/notify';
import type { TestAccount } from '@basset/plugin-api';
import type { NotifySinks } from '../jobs/crawl-notify.ts';

export const PLACEHOLDERS = ['account.username', 'account.password', 'account.email', 'sink.latest_link',
  'sink.latest_code', 'totp'] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];

const PH = /\{\{\s*([a-z_.]+)\s*\}\}/g;

export class PlaceholderError extends Error {}

/** True when `value` is exactly one known placeholder, e.g. "{{account.password}}". */
export function isPlaceholder(value: string): boolean {
  const m = /^\{\{\s*([a-z_.]+)\s*\}\}$/.exec(value.trim());
  return Boolean(m && (PLACEHOLDERS as readonly string[]).includes(m[1]!));
}

/** Placeholders named in a text (known or not). */
export function placeholdersIn(text: string): string[] {
  return [...text.matchAll(PH)].map((m) => m[1]!);
}

export interface SubstituteDeps {
  account: TestAccount;
  /** Message sinks, for {{sink.latest_link}} / {{sink.latest_code}}. */
  sinks?: NotifySinks | null;
  /** Only messages received after this count. */
  since: Date;
  /** Hosts a link may point at (target.allowed_hosts). */
  allowedHosts: string[];
}

async function latestMessage(d: SubstituteDeps) {
  const tries: ['email' | 'sms', string | undefined][] = [['email', d.account.email], ['sms', d.account.phone]];
  let best: { at: string; raw: Awaited<ReturnType<typeof parseMessage>> } | null = null;
  for (const [ch, to] of tries) {
    const sink = ch === 'email' ? d.sinks?.email : d.sinks?.sms;
    if (!sink || !to) continue;
    const list = await sink.list({ to, since: d.since, channel: ch });
    for (const s of list) {
      if (best && s.receivedAt <= best.at) continue;
      best = { at: s.receivedAt, raw: await parseMessage(await sink.get(s.id)) };
    }
  }
  return best?.raw ?? null;
}

/** Replaces every placeholder in `text` with its real value. Unknown placeholders are refused. */
export async function substitute(text: string, d: SubstituteDeps): Promise<string> {
  const names = placeholdersIn(text);
  if (!names.length) return text;
  const values: Record<string, string> = {};
  for (const n of new Set(names)) {
    switch (n) {
      case 'account.username': values[n] = d.account.username; break;
      case 'account.password': values[n] = d.account.password; break;
      case 'account.email':
        if (!d.account.email) throw new PlaceholderError(`account ${d.account.id} has no email`);
        values[n] = d.account.email; break;
      case 'sink.latest_link': case 'sink.latest_code': {
        const m = await latestMessage(d);
        if (!m) throw new PlaceholderError(`no message has reached account ${d.account.id}'s sink address yet`);
        if (n === 'sink.latest_link') {
          const link = m.links.find((l) => { try { const u = new URL(l); return d.allowedHosts.includes(u.host) || d.allowedHosts.includes(u.hostname); } catch { return false; } });
          if (!link) throw new PlaceholderError('the latest message has no link to an allowed host');
          values[n] = link;
        } else {
          const code = /\b(\d{4,8})\b/.exec(m.subject ? `${m.subject}\n${m.text}` : m.text)?.[1];
          if (!code) throw new PlaceholderError('the latest message has no numeric code');
          values[n] = code;
        }
        break;
      }
      case 'totp':
        throw new PlaceholderError('{{totp}} cannot be filled: basset.yaml holds no TOTP seed for test accounts');
      default:
        throw new PlaceholderError(`unknown placeholder {{${n}}}`);
    }
  }
  return text.replace(PH, (_m, n: string) => values[n]!);
}

/**
 * Substitution limited to the account's own fields (no sink, no TOTP): what a login recipe may use
 * when it is replayed by the auth-recipe plugin, which has no message sink.
 */
export function substituteAccount(text: string, account: TestAccount): string {
  return text.replace(PH, (m, n: string) => {
    if (n === 'account.username') return account.username;
    if (n === 'account.password') return account.password;
    if (n === 'account.email' && account.email) return account.email;
    throw new PlaceholderError(`${m} cannot be filled without a message sink or TOTP seed`);
  });
}
