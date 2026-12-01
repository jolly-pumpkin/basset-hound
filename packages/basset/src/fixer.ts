// The fixer's runner-side steps (filled in by build step 6).
import type { Config } from './config.ts';
import type { Store } from './db.ts';

export interface FixerJob { findingId: number; worktree: string; branch: string; inputs: Record<string, string> }

export function prepareFixer(_cfg: Config, _store: Store, _runId: string, log: (s: string) => void): FixerJob | null {
  log('the fixer is not built yet');
  return null;
}

export async function finishFixer(_cfg: Config, _store: Store, _job: FixerJob, r: { status: string; summary: string },
  _log: (s: string) => void): Promise<{ status: string; summary: string }> {
  return r;
}
