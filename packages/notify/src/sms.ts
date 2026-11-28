// SMS encoding and segments (sms_segments check). GSM-7 (3GPP TS 23.038 default alphabet plus its
// extension table, which costs two septets per character) fits 160 characters in one segment and
// 153 per segment when concatenated; anything outside it forces UCS-2: 70, then 67 per segment
// (counted in UTF-16 code units, so an emoji takes two).
const GSM_BASIC = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€\f';
const BASIC = new Set([...GSM_BASIC]);
const EXT = new Set([...GSM_EXT]);

export type SmsEncoding = 'gsm7' | 'ucs2';

export function isGsm7(ch: string): boolean { return BASIC.has(ch) || EXT.has(ch); }

export function smsEncoding(text: string): SmsEncoding {
  return [...text].every(isGsm7) ? 'gsm7' : 'ucs2';
}

export function gsm7Septets(text: string): number {
  let n = 0;
  for (const ch of text) n += EXT.has(ch) ? 2 : 1;
  return n;
}

export function segments(text: string, encoding: SmsEncoding = smsEncoding(text)): number {
  if (encoding === 'gsm7') {
    const s = gsm7Septets(text);
    return s <= 160 ? 1 : Math.ceil(s / 153);
  }
  const units = text.length;          // UTF-16 code units
  return units <= 70 ? 1 : Math.ceil(units / 67);
}

export interface SmsSegmentInfo { encoding: SmsEncoding; segments: number; gsm7Segments: number; offending: string[] }

/** Encoding and segments, plus how many segments the same text would take with the non-GSM characters removed. */
export function smsSegmentInfo(text: string): SmsSegmentInfo {
  const encoding = smsEncoding(text);
  const offending = [...new Set([...text].filter((c) => !isGsm7(c)))];
  const stripped = [...text].filter(isGsm7).join('');
  return { encoding, segments: segments(text, encoding), gsm7Segments: segments(stripped, 'gsm7'), offending };
}
