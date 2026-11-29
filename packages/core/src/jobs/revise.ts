// revise (technical design, "Job handlers"): one round on the same branch with the review comments
// and failed checks, then verify again. Rounds come from one budget, fix.revision_rounds (default 1),
// shared by verify's failures and reviewers' change requests (design addendum 26); once it is used,
// the next failure or change request moves the ticket to needs_human.
import type { FixResult } from '@basset/prompts';
import { runRole } from '../agent.ts';
import { esc } from '../classify/inputs.ts';
import { codeHostFor, fixConfig } from '../codehost.ts';
import type { PrRow } from '../db/rows.ts';
import { checkout, fixSlots, inspectWork, jobDir, reproHandlers } from '../fixer/workspace.ts';
import { dirtyPaths, pushBranch } from '../git.ts';
import type { CoreContext, JobHandler } from './types.ts';
import { JobFailure } from './types.ts';

/**
 * Sends a PR back for one revise round if the budget allows (ticket to fixing, revise enqueued),
 * otherwise hands the ticket to a person. `from` is the ticket's state: verifying (a failed
 * verification) or in_review (a reviewer asked for changes).
 */
export function requestRevision(ctx: CoreContext, actor: string, pr: PrRow, from: 'verifying' | 'in_review', feedback: string, why: string): 'revise' | 'needs_human' {
  const fix = fixConfig(ctx.config, ctx.db);
  const t = ctx.db.repos.tickets.get(pr.ticket_id)!;
  if (t.state !== from) {
    ctx.db.repos.audit.insert({ actor, action: 'revise.skipped', subject: t.id, detail: { pr: pr.id, expected: from, state: t.state, why } });
    return 'needs_human';
  }
  if (pr.revision_rounds >= fix.revision_rounds) {
    ctx.db.repos.prs.update(pr.id, { state: 'changes_requested' });
    ctx.board.transition(t.id, 'needs_human', actor, `${why}; revision rounds used (${pr.revision_rounds} of ${fix.revision_rounds})`.slice(0, 1000));
    return 'needs_human';
  }
  const round = pr.revision_rounds + 1;
  ctx.db.repos.prs.update(pr.id, { state: 'changes_requested', revision_rounds: round });
  ctx.board.transition(t.id, 'fixing', actor, `${why}; revise round ${round} of ${fix.revision_rounds}`.slice(0, 1000));
  ctx.queue.enqueue({ kind: 'revise', subject: t.id, dedupeKey: `revise:${pr.id}:${round}`, params: { pr: pr.id, round, feedback: feedback.slice(0, 20_000) },
    createdBy: actor });
  return 'revise';
}

export const reviseHandler: JobHandler = {
  kind: 'revise',
  role: 'revise',
  implemented: true,
  timeoutMs: (ctx) => ((ctx.config.harness.timeout_s.revise ?? ctx.config.harness.timeout_s.fix ?? 2700) + 30 * 60) * 1000,
  async handle(job, ctx) {
    fixConfig(ctx.config, ctx.db);
    const p = ctx.params as { pr?: string; feedback?: string };
    const pr = p.pr ? ctx.db.repos.prs.get(p.pr) : undefined;
    if (!pr || !pr.head_sha || !pr.base_sha) throw new JobFailure(`revise: no PR ${p.pr ?? '(none)'} with base and head`);
    const t = ctx.db.repos.tickets.get(pr.ticket_id)!;
    if (t.state !== 'fixing') return { outcome: 'nothing_found', summary: `ticket ${t.id} is ${t.state}, not fixing` };

    const host = await codeHostFor(ctx);
    const remote = await host.gitRemote(pr.repo);
    const co = await checkout(ctx, remote, jobDir(ctx, 'revise'), pr.head_sha, pr.branch);
    const slots = { ...fixSlots(ctx, t, co.repoRules), review_comments: esc(p.feedback ?? '') };
    const res = await runRole(ctx, { role: 'revise', job, signal: ctx.signal, workdir: co.dir, slots, handlers: reproHandlers(ctx, t) });
    if (res.outcome === 'failed' || res.outcome === 'timeout') throw new JobFailure(`revise run ${res.runId} ended ${res.outcome}`);
    const env = res.envelope!;
    const handBack = (code: string, detail: string, extra: Record<string, unknown> = {}) => {
      ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'revise.needs_human', subject: t.id, detail: { pr: pr.id, code, detail: detail.slice(0, 2000), run: res.runId, ...extra } });
      ctx.board.transition(t.id, 'needs_human', ctx.actor, `${code}: ${detail}`.slice(0, 1000));
      return { outcome: 'refused' as const, summary: `${code}: ${detail.slice(0, 300)}` };
    };
    if (res.outcome === 'refused') {
      const left = await dirtyPaths(co.dir);
      return handBack(env.refusal?.code ?? 'AMBIGUOUS', env.refusal?.reason ?? '', left.length ? { changed_files_discarded: left.slice(0, 50) } : {});
    }
    if (res.outcome !== 'done' || !env.result) return handBack('NO_RESULT', `the reviser ended ${res.outcome} without a result`);
    const r = env.result as FixResult;
    if (r.branch !== null && r.branch !== pr.branch) return handBack('BRANCH', `revise must stay on ${pr.branch}, not ${r.branch}`);
    const w = await inspectWork(ctx, co.dir, { baseSha: pr.base_sha, branch: pr.branch, ticketId: t.id, mustContain: pr.head_sha });
    if (w.problem) return handBack(w.problem.code, w.problem.detail, { decided_by: 'core' });

    await pushBranch(co.dir, remote, w.headSha, pr.branch);
    ctx.db.repos.prs.update(pr.id, { state: 'verifying', head_sha: w.headSha, changed_lines: w.scope.changedLines });
    ctx.db.repos.audit.insert({ actor: ctx.actor, action: 'revise.pushed', subject: t.id, detail: { pr: pr.id, head: w.headSha, round: pr.revision_rounds } });
    if (pr.number !== null && env.notes_for_humans) await host.comment(pr.repo, pr.number, `Basset revise round ${pr.revision_rounds}: ${env.notes_for_humans}`.slice(0, 60_000));
    ctx.board.transition(t.id, 'verifying', ctx.actor, `revise round ${pr.revision_rounds} pushed ${w.headSha.slice(0, 12)}`);
    ctx.queue.enqueue({ kind: 'verify', subject: t.id, dedupeKey: `verify:${pr.id}:${w.headSha}`, params: { pr: pr.id }, createdBy: ctx.actor });
    return { outcome: 'done', summary: `pushed revise round ${pr.revision_rounds} to ${pr.branch}; verify enqueued` };
  },
};
