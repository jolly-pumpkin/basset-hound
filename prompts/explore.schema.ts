// Result schema for `explore` (prompt templates doc, "Site-map discovery").
import { z } from 'zod';
import { envelope } from './envelope.schema.ts';

export const REFUSAL_CODES = ['REAL_DATA', 'OFF_ALLOWLIST', 'AUTH_WALL'] as const;

export const result = z.strictObject({
  page_name: z.string(),
  tasks: z.array(z.string()),
  risky_controls: z.array(z.strictObject({
    label: z.string(),
    selector: z.string(),
    why: z.enum(['destructive', 'irreversible', 'external_message', 'payment']),
  })),
  looks_real_data: z.boolean(),
});

export const schema = envelope('explore', result, REFUSAL_CODES);
export type ExploreResult = z.output<typeof result>;
