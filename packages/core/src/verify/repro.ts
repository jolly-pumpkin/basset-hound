// Runs a ticket's repro against a base URL: the target (repo.repro, design addendum 27) or a PR
// preview (repro_gone). UI tickets run their standalone Playwright script, logged in through the
// TargetAuth plugin; notification tickets re-run their flow (their flow is the repro) and count as
// present when the same deterministic check fingerprint recurs.
import { runRepro } from '@basset/browser';
import { writeStorageState } from '../browser.ts';
import { browserStage1 } from '../classify/stage1.ts';
import type { TicketRow } from '../db/rows.ts';
import type { CoreContext, JobContext } from '../jobs/types.ts';

export interface ReproOutcome { status: 'present' | 'gone' | 'error' | 'unavailable'; output: string }

/** The same context pointed at another base URL (its host is added to the allowlist). */
export function withBaseUrl<T extends CoreContext>(ctx: T, baseUrl: string): T {
  const t = ctx.config.target;
  if (baseUrl === t.base_url) return ctx;
  const host = new URL(baseUrl).host;
  return { ...ctx, config: { ...ctx.config, target: { ...t, base_url: baseUrl, allowed_hosts: [...new Set([...t.allowed_hosts, host])] } } };
}

function accountOf(ctx: CoreContext, t: TicketRow): string | null {
  const f = ctx.db.repos.findings.get(t.primary_finding_id);
  const run = f ? ctx.db.repos.runs.get(f.run_id) : undefined;
  const job = run ? ctx.db.repos.jobs.get(run.job_id) : undefined;
  return job ? (JSON.parse(job.params) as { account?: string }).account ?? null : null;
}

export async function runTicketRepro(ctx: JobContext, t: TicketRow, baseUrl: string, runId: string): Promise<ReproOutcome> {
  const c = withBaseUrl(ctx, baseUrl);
  const f = ctx.db.repos.findings.get(t.primary_finding_id);
  if (t.repro_script_uri) {
    const state = await writeStorageState(c, accountOf(ctx, t));
    const r = await runRepro(t.repro_script_uri, { baseUrl, storageState: state });
    return { status: r.status, output: r.output };
  }
  if (f && f.surface !== 'ui' && f.source !== 'ai') {
    const r = await browserStage1.replay(c, f, 1, runId);
    return { status: r.present ? 'present' : 'gone', output: r.note ?? '' };
  }
  return { status: 'unavailable', output: f?.surface === 'ui' ? 'this ticket has no standalone repro script (replay-only)'
    : 'an AI notification finding has no code-checkable repro' };
}
