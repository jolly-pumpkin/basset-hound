// Result schema for `crawl_ui` (prompt templates doc, "UI crawler", "Result schema").
import { z } from 'zod';
import { envelope, SEVERITY } from './envelope.schema.ts';

export const REFUSAL_CODES = ['OFF_ALLOWLIST', 'DESTRUCTIVE', 'REAL_DATA', 'AUTH_WALL', 'SESSION_LOST'] as const;
export const MODES = ['functional', 'console', 'usability', 'visual'] as const;
export const FINDING_KINDS = ['blocker', 'contradiction', 'confusion', 'visual', 'console_impact', 'suspicious_content'] as const;

export const finding = z.strictObject({
  kind: z.enum(FINDING_KINDS),
  title: z.string(),
  step: z.number().int(),
  expected: z.string().nullable(),
  observed: z.string(),
  attribution: z.enum(['app_defect']),
  severity: SEVERITY,
  confidence: z.number(),
  evidence_ids: z.array(z.string()),
  repro_steps: z.array(z.string()),
});

export const result = z.strictObject({
  task_status: z.enum(['completed', 'blocked_by_bug', 'blocked_by_stop_rule', 'budget_exhausted']),
  steps_taken: z.number().int(),
  findings: z.array(finding),
  new_routes_seen: z.array(z.string()),
});

export const schema = envelope('crawl_ui', result, REFUSAL_CODES);
export type CrawlUiResult = z.output<typeof result>;
export type CrawlUiFinding = z.output<typeof finding>;
