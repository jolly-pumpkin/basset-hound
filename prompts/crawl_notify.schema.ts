// Result schema for `crawl_notify` (prompt templates doc, "Notification crawler").
import { z } from 'zod';
import { envelope, SEVERITY } from './envelope.schema.ts';

export const REFUSAL_CODES = ['REAL_RECIPIENT', 'REAL_DATA'] as const;

export const result = z.strictObject({
  expected_message: z.string(),
  findings: z.array(z.strictObject({
    kind: z.enum(['wrong_message', 'wrong_recipient_data', 'locale', 'rendering', 'personalization', 'sms_format', 'tone_mismatch']),
    title: z.string(),
    quote: z.string(),
    severity: SEVERITY,
    confidence: z.number(),
    evidence_ids: z.array(z.string()),
  })),
});

export const schema = envelope('crawl_notify', result, REFUSAL_CODES);
export type CrawlNotifyResult = z.output<typeof result>;
