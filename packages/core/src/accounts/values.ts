// Values the core generates for a test account it creates (design addendum 49): a non-secret
// label in both credentials modes, and with credentials: basset an email (from email_template, on a
// sink domain), a username and a strong password. Secret values join the process-wide redaction
// list the moment they exist, so they never reach evidence, logs, audit or facts.
import { randomBytes, randomInt } from 'node:crypto';
import type { TestAccount } from '@basset/plugin-api';
import { emailDomain, sinkDomainAllowed, type BassetConfig } from '../config/schema.ts';
import { addRuntimeSecret } from '../log.ts';
import type { NewAccountValues } from '../scout/placeholders.ts';

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT = '23456789';
const SYMBOL = '!#%+-.=?@_~';

/** A random password from crypto: at least 24 chars, with upper, lower, digit and symbol. */
export function generatePassword(length = 28): string {
  const n = Math.max(24, length);
  const all = UPPER + LOWER + DIGIT + SYMBOL;
  const chars = [UPPER, LOWER, DIGIT, SYMBOL].map((set) => set[randomInt(set.length)]!);
  while (chars.length < n) chars.push(all[randomInt(all.length)]!);
  for (let i = chars.length - 1; i > 0; i--) {         // Fisher-Yates, so the classes are not in front
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

const hex = (bytes: number) => randomBytes(bytes).toString('hex');

export interface GeneratedValues extends NewAccountValues { rand: string }

/** Fresh {{new.*}} values for one creation. */
export function generateNewValues(config: BassetConfig): GeneratedValues {
  const a = config.target.account_creation;
  const rand = hex(4);
  const v: GeneratedValues = { rand, label: `basset-${hex(3)}`, display_name: `Basset Test ${hex(2)}` };
  if (a.credentials === 'basset') {
    const fill = (t: string) => t.replace(/\{\{\s*rand\s*\}\}/g, rand);
    v.email = fill(a.email_template ?? `basset+${rand}@invalid.test`);
    v.username = a.username_template ? fill(a.username_template).replace(/\{\{\s*email\s*\}\}/g, v.email) : v.email;
    v.password = generatePassword();
  }
  registerSecretValues(v);
  return v;
}

/** Masks the secret values (password, email, username) everywhere from now on. The label is not secret. */
export function registerSecretValues(v: { password?: string; email?: string; username?: string; phone?: string; login_url?: string }): void {
  for (const k of ['password', 'email', 'username', 'phone', 'login_url'] as const) addRuntimeSecret(v[k]);
}

/** True when the address is on a notifications.sink_allowlist.email_domains domain. */
export function emailOnSink(config: BassetConfig, email: string | null | undefined): boolean {
  return Boolean(email && email.includes('@') && sinkDomainAllowed(config.notifications.sink_allowlist.email_domains, emailDomain(email)));
}

export class SinkAddressError extends Error {}

/** Refuses to type an address that could receive real mail (credentials: basset). */
export function assertSinkEmail(config: BassetConfig, email: string | null | undefined): void {
  if (!emailOnSink(config, email)) {
    throw new SinkAddressError(`refused: the generated email's domain is not in notifications.sink_allowlist.email_domains, so it could receive real mail (check target.account_creation.email_template)`);
  }
}

/** The account being created, shaped as a TestAccount so {{sink.*}} reads its own sink address. */
export function newAccountAsTestAccount(role: string, v: NewAccountValues): TestAccount {
  return { id: v.label, role, username: v.username ?? v.label, password: v.password ?? '', ...(v.email ? { email: v.email } : {}) };
}
