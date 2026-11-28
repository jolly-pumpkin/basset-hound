// Result schema for `classify` (prompt templates doc, "Classifier"). Field order is kept so
// the reasoning is written before the decision.
import { z } from 'zod';
import { envelope, SEVERITY } from './envelope.schema.ts';

export const REFUSAL_CODES = ['HUMAN_TOUCHED'] as const;

export const result = z.strictObject({
  summary: z.string(),
  candidate_comparisons: z.array(z.strictObject({
    candidate_id: z.string(),
    same_trigger: z.boolean(),
    same_behavior: z.boolean(),
    note: z.string(),
  })),
  decision: z.enum(['duplicate', 'promote', 'archive', 'needs_design', 'abstain']),
  duplicate_of: z.string().nullable(),
  archive_reason: z.enum(['previously_rejected', 'known_quirk', 'environment', 'not_reproducible']).nullable(),
  cited_verdict_ids: z.array(z.string()),
  severity: SEVERITY.nullable(),
  confidence: z.enum(['high', 'medium', 'low']),
  what_would_settle_it: z.string().nullable(),
});

export const schema = envelope('classify', result, REFUSAL_CODES);
export type ClassifyResult = z.output<typeof result>;
