// Result schema for `scout` (prompt templates doc, "Scout"). Kept flat like every schema here:
// string enums, every field required, null allowed where the doc writes `| null` (and for the two
// objects a refused run may not have reached).
import { z } from 'zod';
import { envelope } from './envelope.schema.ts';

export const REFUSAL_CODES = ['AUTH_WALL', 'OFF_ALLOWLIST', 'REAL_DATA', 'DESTRUCTIVE'] as const;

const evidence = z.array(z.string());

// wait_until and capture are for account creation recipes (scout.account, design addendum 49);
// a login recipe that uses them is rejected by code.
export const RECIPE_ACTIONS = ['goto', 'click', 'type', 'wait_for', 'read_sink', 'wait_until', 'capture'] as const;

export const result = z.strictObject({
  login_recipe: z.strictObject({
    method: z.enum(['form', 'sso', 'magic_link', 'mfa']),
    steps: z.array(z.strictObject({
      action: z.enum(RECIPE_ACTIONS),
      selector: z.string().nullable(),
      value: z.string().nullable(),
    })),
    evidence_ids: evidence,
  }).nullable(),
  logged_in_check: z.strictObject({
    selector: z.string(),
    session_note: z.string().nullable(),
    evidence_ids: evidence,
  }).nullable(),
  interruptions: z.array(z.strictObject({
    name: z.string(),
    dismiss_selector: z.string(),
    persists_after_dismiss: z.boolean(),
    evidence_ids: evidence,
  })),
  readiness: z.array(z.strictObject({
    route: z.string(),
    ready_selector: z.string().nullable(),
    gone_selector: z.string().nullable(),
    evidence_ids: evidence,
  })),
  notifications: z.array(z.strictObject({
    channel: z.enum(['email', 'sms']),
    to: z.string(),
    delay_s: z.number(),
    evidence_ids: evidence,
  })),
  quirks: z.array(z.strictObject({
    note: z.string(),
    route: z.string().nullable(),
    evidence_ids: evidence,
  })),
  changed_since_known: z.array(z.strictObject({
    fact_key: z.string(),
    status: z.enum(['still_true', 'changed', 'gone']),
  })),
});

export const schema = envelope('scout', result, REFUSAL_CODES);
export type ScoutResult = z.output<typeof result>;
