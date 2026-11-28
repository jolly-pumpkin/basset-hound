import { citedSelector, type Step } from '@basset/browser';
import type { FindingRow } from '../db/rows.ts';

/** The element an AI finding cites (the target of its last targeted step). */
export function citedSelectorOf(f: FindingRow): string | null {
  try { return citedSelector(JSON.parse(f.repro_steps) as Step[]); } catch { return null; }
}
