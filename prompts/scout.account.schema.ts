// Result schema for the account scout (`scout.account`), a scout sub-template that learns how to
// create a test account (and, if the app has one, how to retire it) with placeholders only (design
// addendum 49). [inferred], like scout.repo. Flat: every field required, null allowed.
import { z } from 'zod';
import { envelope } from './envelope.schema.ts';
import { RECIPE_ACTIONS } from './scout.schema.ts';

export const REFUSAL_CODES = ['AUTH_WALL', 'OFF_ALLOWLIST', 'REAL_DATA', 'DESTRUCTIVE', 'NO_CREATE_PATH', 'NEEDS_PAYMENT'] as const;

/** What a capture step's value names: the field of the new account the element shows. */
export const CAPTURE_FIELDS = ['username', 'password', 'email', 'phone', 'login_url'] as const;

const evidence = z.array(z.string());
const steps = z.array(z.strictObject({
  action: z.enum(RECIPE_ACTIONS),
  selector: z.string().nullable(),
  value: z.string().nullable(),
}));

export const result = z.strictObject({
  create_recipe: z.strictObject({
    steps,
    created_check: z.string(),             // a selector that shows the creation succeeded
    label_field_found: z.boolean(),        // {{new.label}} was typed into a free-text field
    label_note: z.string().nullable(),     // when not: how the recipe finds the new row instead
    evidence_ids: evidence,
  }).nullable(),
  retire_recipe: z.strictObject({
    steps,
    gone_check: z.string().nullable(),     // a selector that shows the account is retired
    evidence_ids: evidence,
  }).nullable(),
  retire_note: z.string().nullable(),      // why there is no retire recipe, or what to know about it
  changed_since_known: z.array(z.strictObject({
    fact_key: z.string(),
    status: z.enum(['still_true', 'changed', 'gone']),
  })),
});

export const schema = envelope('scout', result, REFUSAL_CODES);
export type ScoutAccountResult = z.output<typeof result>;
