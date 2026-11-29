// Result schema for `scout.tools`: the capability probe's "tiny scout run that lists its tools"
// (technical design, "Onboarding scout", Stage 1). [inferred] like scout.repo (design addendum 33).
import { z } from 'zod';
import { envelope } from './envelope.schema.ts';

export const REFUSAL_CODES = null;

export const result = z.strictObject({
  tools: z.array(z.string()),
});

export const schema = envelope('scout', result, REFUSAL_CODES);
export type ScoutToolsResult = z.output<typeof result>;
