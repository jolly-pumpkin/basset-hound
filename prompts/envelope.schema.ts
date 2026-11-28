// Common result envelope (prompt templates doc, "Common result envelope"), with the
// technical design's flat-schema rule: every field required, null allowed, no oneOf.
// role uses the plugin-api Role names (design addendum 1 in docs/architecture.md).
import { z } from 'zod';

export const SEVERITY = z.enum(['critical', 'major', 'minor', 'trivial']);

export function envelope<R extends z.ZodType>(role: string, result: R, refusalCodes: readonly [string, ...string[]] | null) {
  return z.strictObject({
    schema_version: z.literal('1'),
    role: z.literal(role),
    job_id: z.string(),
    outcome: z.enum(['done', 'nothing_found', 'refused', 'failed']),
    refusal: z.strictObject({
      code: refusalCodes ? z.enum(refusalCodes) : z.string(),
      reason: z.string(),
    }).nullable(),
    result: result.nullable(),
    notes_for_humans: z.string().nullable(),
  });
}
