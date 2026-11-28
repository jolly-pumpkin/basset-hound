// Result schema for `revise`: the fix schema, plus the REVIEWER_DISAGREEMENT stop rule
// (prompt templates doc, "Revise round").
import { envelope } from './envelope.schema.ts';
import { REFUSAL_CODES as FIX_CODES, result } from './fix.schema.ts';

export const REFUSAL_CODES = [...FIX_CODES, 'REVIEWER_DISAGREEMENT'] as const;
export { result };
export const schema = envelope('revise', result, REFUSAL_CODES);
