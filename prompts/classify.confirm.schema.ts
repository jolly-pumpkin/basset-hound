// Result schema for the classify confirm stage: the prompt templates doc's "Finding judge"
// (§Verifier A), run as a classify-role sub-call (design addendum 8 in docs/architecture.md).
// The core, not the model, sets the label from replay_results; `overall` is a cross-check.
import { z } from 'zod';
import { envelope } from './envelope.schema.ts';

export const REFUSAL_CODES = null;

export const result = z.strictObject({
  replay_results: z.array(z.strictObject({
    replay: z.number().int(),
    description: z.string(),
    verdict: z.enum(['present', 'absent', 'cannot_tell']),
    evidence_ids: z.array(z.string()),
  })),
  overall: z.enum(['confirmed', 'flaky', 'not_reproduced', 'cannot_tell']),
});

export const schema = envelope('classify', result, REFUSAL_CODES);
export type ClassifyConfirmResult = z.output<typeof result>;
