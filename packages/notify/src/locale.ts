// Language detection for the wrong_locale check: franc (trigram statistics) on the message text,
// compared with the account locale's language. Short or ambiguous text gives no answer, and no
// answer is never a finding.
import { francAll } from 'franc-min';

/** ISO 639-1 (from a BCP 47 locale such as fr-FR) to the ISO 639-3 codes franc returns. */
const ISO3: Record<string, string> = {
  en: 'eng', fr: 'fra', de: 'deu', es: 'spa', it: 'ita', pt: 'por', nl: 'nld', sv: 'swe', da: 'dan', no: 'nob', nb: 'nob',
  fi: 'fin', pl: 'pol', cs: 'ces', ru: 'rus', uk: 'ukr', tr: 'tur', ja: 'jpn', zh: 'cmn', ko: 'kor', ar: 'arb', he: 'heb', hi: 'hin',
};

export const MIN_DETECT_CHARS = 60;
/**
 * franc scores languages relative to the best (1.0). Short English often scores a near tie with
 * French or Portuguese, so the account's language counts as absent only when it scores at most this.
 */
export const ABSENT_BELOW = 0.85;

export function localeLanguage(locale: string): string | null {
  return ISO3[locale.toLowerCase().split(/[-_]/)[0]!] ?? null;
}

/** Text for detection: no URLs, e-mail addresses, numbers or codes. */
export function detectableText(text: string): string {
  return text.replace(/https?:\/\/\S+/g, ' ').replace(/\S+@\S+/g, ' ').replace(/[\d#%$€£]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** ISO 639-3 code of the most likely language, or null when the text is too short or franc is unsure. */
export function detectLanguage(text: string): string | null {
  const t = detectableText(text);
  if (t.length < MIN_DETECT_CHARS) return null;
  const top = francAll(t, { minLength: MIN_DETECT_CHARS })[0];
  return !top || top[0] === 'und' ? null : top[0];
}

/**
 * Whether text is clearly not in `want` (ISO 639-3): long enough, a different top language, and
 * `want` scoring at most ABSENT_BELOW. Returns the detected language, or null for "no finding".
 */
export function clearlyNotIn(text: string, want: string): string | null {
  const t = detectableText(text);
  if (t.length < MIN_DETECT_CHARS) return null;
  const all = francAll(t, { minLength: MIN_DETECT_CHARS });
  const top = all[0];
  if (!top || top[0] === 'und' || top[0] === want) return null;
  const score = all.find(([l]) => l === want)?.[1] ?? 0;
  return score <= ABSENT_BELOW ? top[0] : null;
}
