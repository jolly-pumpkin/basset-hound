// Result schema for `review_pr`, the optional PR judge (prompt templates doc, "B. PR judge").
// The doc lists no refusal codes for this role, so refusal.code is a free string.
import { z } from 'zod';
import { envelope } from './envelope.schema.ts';

export const REFUSAL_CODES = null;

export const result = z.strictObject({
  issues: z.array(z.strictObject({
    kind: z.enum(['test_not_exercising', 'special_case', 'symptom_only', 'unrelated_change', 'product_call']),
    file: z.string(),
    line: z.number().int().nullable(),
    explanation: z.string(),
    confidence: z.enum(['high', 'medium', 'low']),
  })),
  recommendation: z.enum(['ready_for_review', 'send_back_once', 'needs_human']),
});

export const schema = envelope('review_pr', result, REFUSAL_CODES);
export type ReviewPrResult = z.output<typeof result>;
