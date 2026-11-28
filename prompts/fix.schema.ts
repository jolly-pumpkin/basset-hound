// Result schema for `fix` (prompt templates doc, "Fixer").
import { z } from 'zod';
import { envelope } from './envelope.schema.ts';

export const REFUSAL_CODES = ['CANNOT_REPRODUCE', 'PRODUCT_CALL', 'FORBIDDEN_AREA', 'TOO_LARGE', 'NO_FAILING_TEST',
  'TEST_LOOKS_WRONG', 'AMBIGUOUS'] as const;

export const result = z.strictObject({
  reproduced: z.boolean(),
  repro_observation: z.string(),
  root_cause: z.string().nullable(),
  files_changed: z.array(z.string()),
  tests_added: z.array(z.strictObject({
    file: z.string(), name: z.string(), failed_before: z.boolean(), passes_after: z.boolean(),
  })),
  existing_tests_run: z.string().nullable(),
  branch: z.string().nullable(),
  pr_url: z.string().nullable(),
  design_question: z.string().nullable(),
});

export const schema = envelope('fix', result, REFUSAL_CODES);
export type FixResult = z.output<typeof result>;
