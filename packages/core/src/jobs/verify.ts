// verify (technical design, "Job handlers" and "Fixer verification"): code only and authoritative.
// From fresh clones the fixer never touched it runs no_weakened_tests, scope, fail_first, suite, ci
// and repro_gone, then the optional review_pr role (OPEN, review_pr.enabled, off by default) once
// every code check passed. Each result is a verifications row; the table is posted on the PR (the
// first verification is the PR's first comment). Pass: mark ready, ticket in_review. A failure:
// one revise round if the budget allows (design addendum 26), else needs_human.
import type { ReviewPrResult } from '@basset/prompts';
import { resolveHarness, runRole } from '../agent.ts';
import { esc } from '../classify/inputs.ts';
import { codeHostFor, fixConfig } from '../codehost.ts';
import type { BassetConfig } from '../config/schema.ts';
import { commandsOf, jobDir, ticketJson } from '../fixer/workspace.ts';
import { unifiedDiff } from '../git.ts';
import { runChecks, type CheckResult } from '../verify/checks.ts';
import { runTicketRepro } from '../verify/repro.ts';
import { verificationTable } from '../verify/table.ts';
import { requestRevision } from './revise.ts';
import type { JobContext, JobHandler } from './types.ts';
import { JobFailure } from './types.ts';

/** Test hooks: shorter CI polling. */
export interface VerifyOptions { ciPollMs?: number; ciTimeoutMs?: number }
let verifyOptions: VerifyOptions = {};
export function setVerifyOptions(o: VerifyOptions): void { verifyOptions = o; }

const OTHER_FAMILY: Record<string, string> = { 'claude-code': 'codex', codex: 'claude-code' };

/** review_pr's harness: review_pr.harness, else harness.roles.review_pr, else the other family from the fixer's. */
export function reviewHarness(config: BassetConfig, available: string[]): { harness: string; model: string | null } {
  const alias = (harness: string, a: string | null) => {
    if (!a) return null;
    const table = config.harness.models[harness];
    return table && a in table ? table[a] ?? null : a;
  };
  if (config.review_pr.harness) return { harness: config.review_pr.harness, model: alias(config.review_pr.harness, config.review_pr.model) };
  if (config.harness.roles.review_pr) return resolveHarness(config, 'review_pr');
  const other = OTHER_FAMILY[resolveHarness(config, 'fix').harness];
  if (other && available.includes(other)) return { harness: other, model: alias(other, config.review_pr.model) };
  const r = resolveHarness(config, 'review_pr');
  return { harness: r.harness, model: config.review_pr.model ? alias(r.harness, config.review_pr.model) : r.model };
}

async function reviewPr(ctx: JobContext, ticketJsonText: string, diff: string, checks: CheckResult[]): Promise<CheckResult> {
  const { harness, model } = reviewHarness(ctx.config, ctx.harnesses.names());
  const res = await runRole(ctx, { role: 'review_pr', job: ctx.job, signal: ctx.signal, harness, model, slots: {
    ticket_json: ticketJsonText,
    unified_diff: esc(diff.slice(0, 200_000)),
    'fail_first, suite, CI, scope, weakened_tests results': esc(checks.map((c) => `${c.name}: ${c.skipped ? 'skipped' : c.passed ? 'pass' : 'fail'}: ${c.detail.slice(0, 600)}`).join('\n')),
  } });
  if (res.outcome === 'failed' || res.outcome === 'timeout') throw new JobFailure(`review_pr run ${res.runId} ended ${res.outcome}`);
  if (res.outcome !== 'done' || !res.envelope?.result) {
    return { name: 'review_pr', passed: false, skipped: false, detail: `the reviewer ${res.outcome === 'refused' ? `refused (${res.envelope?.refusal?.code ?? ''}): ${res.envelope?.refusal?.reason ?? ''}` : `ended ${res.outcome}`}` };
  }
  const r = res.envelope.result as ReviewPrResult;
  // Only high-confidence issues fail the check; medium and low are shown to the human reviewer.
  const high = r.issues.filter((i) => i.confidence === 'high');
  const lines = r.issues.map((i) => `[${i.confidence}] ${i.kind} ${i.file}${i.line !== null ? `:${i.line}` : ''}: ${i.explanation}`);
  return { name: 'review_pr', passed: high.length === 0, skipped: false,
    detail: [`${high.length} high, ${r.issues.length - high.length} medium/low issue(s); reviewer recommends ${r.recommendation}`, ...lines].join('\n') };
}

export const verifyHandler: JobHandler = {
  kind: 'verify',
  implemented: true,
  timeoutMs: () => 90 * 60_000,                    // ci alone may poll for 60 minutes
  async handle(job, ctx) {
    const fix = fixConfig(ctx.config, ctx.db);
    const p = ctx.params as { pr?: string };
    const pr = p.pr ? ctx.db.repos.prs.get(p.pr) : undefined;
    if (!pr || pr.number === null || !pr.head_sha || !pr.base_sha) throw new JobFailure(`verify: no PR ${p.pr ?? '(none)'} with a number, base and head`);
    const t = ctx.db.repos.tickets.get(pr.ticket_id)!;
    if (t.state !== 'verifying' || pr.state !== 'verifying') return { outcome: 'nothing_found', summary: `ticket ${t.id} is ${t.state}, PR is ${pr.state}` };

    const host = await codeHostFor(ctx);
    const remote = await host.gitRemote(pr.repo);
    const workRoot = jobDir(ctx, 'verify');
    let reproRun: string | null = null;
    const results = await runChecks({
      config: ctx.config, fix, commands: commandsOf(ctx), remote, host, repo: pr.repo, prNumber: pr.number, baseSha: pr.base_sha,
      headSha: pr.head_sha, workRoot, signal: ctx.signal, ...verifyOptions,
      repro: async (url) => {
        reproRun ??= ctx.db.repos.runs.start({ jobId: job.id, role: 'verify', mode: 'repro_gone' });
        return runTicketRepro(ctx, t, url, reproRun);
      },
    });
    if (reproRun) ctx.db.repos.runs.finish(reproRun, { outcome: 'done' });
    if (ctx.config.review_pr.enabled && results.every((r) => r.passed)) {
      const diff = await unifiedDiff(`${workRoot}/head`, pr.base_sha, pr.head_sha);
      results.push(await reviewPr(ctx, ticketJson(ctx, t), diff, results));
    }

    for (const r of results) {
      ctx.db.repos.verifications.insert({ prId: pr.id, headSha: pr.head_sha, check: r.name, passed: r.passed,
        detail: r.skipped ? r.detail : r.detail.slice(0, 8000) });
    }
    await host.comment(pr.repo, pr.number, verificationTable(pr.head_sha, results));
    const failed = results.filter((r) => !r.passed);
    if (!failed.length) {
      await host.markReady(pr.repo, pr.number);
      ctx.db.repos.prs.update(pr.id, { state: 'ready' });
      ctx.board.transition(t.id, 'in_review', ctx.actor, `verification passed at ${pr.head_sha.slice(0, 12)}; PR #${pr.number} marked ready`);
      return { outcome: 'done', summary: `all ${results.length} checks passed; PR #${pr.number} ready for review` };
    }
    // The fixer sees what failed and why, never the checklist of what is checked.
    const feedback = failed.map((r) => `Independent verification failed (${r.name}):\n${r.detail.slice(0, 4000)}`).join('\n\n');
    const next = requestRevision(ctx, ctx.actor, pr, 'verifying', feedback, `verification failed: ${failed.map((r) => r.name).join(', ')}`);
    return { outcome: 'done', summary: `failed: ${failed.map((r) => r.name).join(', ')}; ${next === 'revise' ? 'revise enqueued' : 'needs_human'}` };
  },
};
