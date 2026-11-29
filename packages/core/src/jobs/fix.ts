// fix (technical design, "Job handlers"): move the ticket to fixing, check out the target repo at
// its default branch, run the fix role; a refusal (7 codes) moves the ticket to needs_human with the
// code; otherwise the core checks the agent's commits (branch, scope, harness files), pushes the
// basset/* branch, opens a draft PR, moves the ticket to verifying and enqueues verify (design
// addendum 23). The queue scan enqueues fix only under fix.per_hour and fix.max_open_prs; the
// handler checks both again, so a hand-enqueued fix respects them too.
import { refusalCodesFor, type FixResult } from '@basset/prompts';
import { runRole } from '../agent.ts';
import { iso } from '../clock.ts';
import { codeHostFor, fixConfig, repoName } from '../codehost.ts';
import { dirtyPaths, pushBranch } from '../git.ts';
import { checkout, fixSlots, inspectWork, jobDir, prBody, reproHandlers } from '../fixer/workspace.ts';
import { findingFields } from '../classify/inputs.ts';
import type { CoreContext, JobContext, JobHandler, JobResult } from './types.ts';
import { JobFailure } from './types.ts';

export const FIX_REFUSAL_CODES: readonly string[] = refusalCodesFor('fix') ?? [];

/** Fix runs started in the last hour (for fix.per_hour), not counting `exceptJob`. */
export function fixesLastHour(ctx: CoreContext, exceptJob: string | null = null): number {
  const since = iso(new Date(ctx.clock.now().getTime() - 3600_000));
  return ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE kind = 'fix' AND created_at > :since AND id != :except
    AND state != 'cancelled'`, { since, except: exceptJob ?? '' })?.n ?? 0;
}

/** Why a new fix may not start now, or null (fix.per_hour, fix.max_open_prs). */
export function fixCapacity(ctx: CoreContext, exceptJob: string | null = null): string | null {
  const fix = ctx.config.fix;
  if (!fix) return 'fix is not configured';
  const open = ctx.db.repos.prs.openCount();
  if (open >= fix.max_open_prs) return `fix.max_open_prs reached (${open} open)`;
  const recent = fixesLastHour(ctx, exceptJob);
  if (recent >= fix.per_hour) return `fix.per_hour reached (${recent} in the last hour)`;
  return null;
}

/** Ticket to needs_human with a reason; the summary names the code. */
function handBack(ctx: JobContext, ticketId: string, code: string, detail: string, audit: Record<string, unknown> = {}): JobResult {
  ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'fix.needs_human', subject: ticketId, detail: { code, detail: detail.slice(0, 2000), ...audit } });
  ctx.board.transition(ticketId, 'needs_human', ctx.actor, `${code}: ${detail}`.slice(0, 1000));
  return { outcome: 'refused', summary: `${code}: ${detail.slice(0, 300)}` };
}

export const fixHandler: JobHandler = {
  kind: 'fix',
  role: 'fix',
  implemented: true,
  timeoutMs: (ctx) => ((ctx.config.harness.timeout_s.fix ?? 2700) + 30 * 60) * 1000,     // the agent, plus clone and setup
  async handle(job, ctx) {
    const fix = fixConfig(ctx.config, ctx.db);
    const ticketId = job.subject;
    const t = ticketId ? ctx.db.repos.tickets.get(ticketId) : undefined;
    if (!t) throw new JobFailure(`fix: no ticket ${ticketId ?? '(none)'}`);
    if (t.state === 'ready_to_fix') {
      const full = fixCapacity(ctx, job.id);
      if (full) return { outcome: 'nothing_found', summary: `not started: ${full}` };
      ctx.board.transition(t.id, 'fixing', ctx.actor, 'fix job claimed the ticket');
    } else if (t.state !== 'fixing') {
      return { outcome: 'nothing_found', summary: `ticket ${t.id} is ${t.state}, not ready_to_fix` };
    }

    const host = await codeHostFor(ctx);
    const repo = repoName(ctx.config);
    const remote = await host.gitRemote(repo);
    const co = await checkout(ctx, remote, jobDir(ctx, 'fix'), fix.repo.default_branch);
    const res = await runRole(ctx, { role: 'fix', job, signal: ctx.signal, workdir: co.dir, slots: fixSlots(ctx, t, co.repoRules),
      handlers: reproHandlers(ctx, t) });
    if (res.outcome === 'failed' || res.outcome === 'timeout') throw new JobFailure(`fix run ${res.runId} ended ${res.outcome}`);
    const env = res.envelope!;

    if (res.outcome === 'refused') {
      const code = env.refusal?.code ?? 'AMBIGUOUS';
      // A refusal changes nothing: any commit or edit left behind is recorded and discarded.
      const left = await dirtyPaths(co.dir);
      const extra: Record<string, unknown> = { run: res.runId };
      if (left.length) extra.changed_files_discarded = left.slice(0, 50);
      const question = (env.result as FixResult | null)?.design_question;
      return handBack(ctx, t.id, code, [env.refusal?.reason ?? '', question ? `Question: ${question}` : ''].filter(Boolean).join(' '), extra);
    }
    if (res.outcome !== 'done' || !env.result) return handBack(ctx, t.id, 'NO_RESULT', `the fixer ended ${res.outcome} without a result`, { run: res.runId });

    const r = env.result as FixResult;
    const w = await inspectWork(ctx, co.dir, { baseSha: co.baseSha, branch: r.branch, ticketId: t.id });
    if (w.problem) return handBack(ctx, t.id, w.problem.code, w.problem.detail, { run: res.runId, decided_by: 'core', changed_lines: w.scope.changedLines });

    await host.createBranch(repo, w.branch, co.baseSha);
    await pushBranch(co.dir, remote, w.headSha, w.branch);
    const f = ctx.db.repos.findings.get(t.primary_finding_id);
    const evidence = f ? findingFields(ctx.db, f, t.id).evidence : [];
    const pr = await host.openDraftPr({ repo, branch: w.branch, base: fix.repo.default_branch, title: `fix: ${t.title}`.slice(0, 120),
      body: prBody(t, r, env.notes_for_humans, evidence) });
    const prId = ctx.db.repos.prs.insert({ ticketId: t.id, repo, branch: w.branch, number: pr.number, url: pr.url, state: 'verifying',
      changedLines: w.scope.changedLines, baseSha: co.baseSha, headSha: w.headSha });
    ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'fix.pr_opened', subject: t.id, detail: { pr: prId, number: pr.number, url: pr.url, branch: w.branch, head: w.headSha } });
    ctx.board.transition(t.id, 'verifying', ctx.actor, `draft PR #${pr.number} opened`);
    ctx.queue.enqueue({ kind: 'verify', subject: t.id, dedupeKey: `verify:${prId}:${w.headSha}`, params: { pr: prId }, createdBy: ctx.actor });
    return { outcome: 'done', summary: `draft PR #${pr.number} (${w.scope.changedLines} changed lines); verify enqueued` };
  },
};
