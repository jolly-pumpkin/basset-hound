// Result schema for the repo scout (`scout.repo`), a scout sub-template. The prompt templates doc
// has no prompt for it (design addendum 20); this pair is [inferred], added by a reviewed change
// (design addendum 33). Flat: every field required, null allowed.
import { z } from 'zod';
import { envelope } from './envelope.schema.ts';

export const REFUSAL_CODES = ['NEEDS_SECRETS', 'NO_TESTS', 'UNCLEAR'] as const;

const command = z.strictObject({ cmd: z.string(), sources: z.array(z.string()) }).nullable();

export const result = z.strictObject({
  install: command,
  start: z.strictObject({ cmd: z.string(), ready_url: z.string(), sources: z.array(z.string()) }).nullable(),
  test: command,
  single_test: z.strictObject({ cmd: z.string(), sample_file: z.string(), sources: z.array(z.string()) }).nullable(),
  changed_since_known: z.array(z.strictObject({
    fact_key: z.string(),
    status: z.enum(['still_true', 'changed', 'gone']),
  })),
});

export const schema = envelope('scout', result, REFUSAL_CODES);
export type ScoutRepoResult = z.output<typeof result>;
