// classify (technical design, "Job handlers"; design addenda 8, 9, 11, 19 in docs/architecture.md).
// Batches of up to 10 unlabelled findings. For each finding:
//   exact match  its fingerprint already maps to a ticket: link it, no replays, no model call
//   stage 1      replay crawl.replays times; signal and probe findings are labelled by recurrence,
//                AI findings by the confirm judge (classify.confirm), and code sets the label
//   below min    labelled below crawl.triage_min_label: no ticket (the fingerprint is still recorded)
//   stage 2      classify (dedupe) against 5 code-picked candidates; a duplicate merges only when the
//                swapped question (subject and candidate exchanged, candidates reversed) agrees
// The label, ticket, link and fingerprint for a finding are written in one transaction.
import type { ClassifyConfirmResult, ClassifyResult } from '@basset/prompts';
import { accountRoleOf, runRole, type RoleRunResult } from '../agent.ts';
import { pickCandidates, shuffled, type Candidate } from '../classify/candidates.ts';
import { classifyInput, confirmSlots, findingFields, type TicketFields } from '../classify/inputs.ts';
import { writeRepro } from '../classify/repro.ts';
import { browserStage1, LABEL_RANK, labelFrom, stepsOf, type ReplayOutcome, type Stage1Deps } from '../classify/stage1.ts';
import type { FindingRow, TicketRow } from '../db/rows.ts';
import { deploymentSlots } from '../prompts.ts';
import { notesFor } from '../scout/notes.ts';
import { rng } from './crawl-ui.ts';
import type { JobContext, JobHandler } from './types.ts';
import { JobFailure } from './types.ts';

export const CLASSIFY_BATCH = 10;

export type FindingOutcome =
  | { finding: string; result: 'merged_exact' | 'merged'; ticket: string }
  | { finding: string; result: 'below_min'; label: string }
  | { finding: string; result: 'ticket'; ticket: string; state: string; decision: string }
  | { finding: string; result: 'skipped'; reason: string };

type Label = 'confirmed' | 'flaky' | 'unconfirmed';

function decisionOf(res: RoleRunResult): ClassifyResult | null {
  if (res.outcome !== 'done' || !res.envelope?.result) return null;
  return res.envelope.result as ClassifyResult;
}

async function judge(ctx: JobContext, job: JobContext['job'], f: FindingRow, replays: ReplayOutcome[]): Promise<number> {
  const fields = findingFields(ctx.db, f);
  const step = (stepsOf(ctx, f).at(-1)?.n) ?? null;
  const res = await runRole(ctx, {
    role: 'classify', template: 'classify.confirm', job, signal: ctx.signal, mode: 'confirm',
    slots: confirmSlots({ ...fields, step }, replays.map((r, i) => ({
      replay: i + 1, evidence: r.evidenceIds, console: r.console.join('\n'), network: r.network.join('\n'),
      note: [r.note, r.citedText !== null ? `cited element shows: "${r.citedText}"` : null, r.dom ? `page text:\n${r.dom}` : null]
        .filter(Boolean).join('\n') || null,
    }))),
  });
  if (res.outcome === 'failed' || res.outcome === 'timeout') throw new JobFailure(`confirm judge run ${res.runId} ended ${res.outcome}`);
  const out = res.envelope?.result as ClassifyConfirmResult | null | undefined;
  if (!out) return 0;
  // Code, not the model, counts: one answer per replay number; cannot_tell is not present.
  const seen = new Set<number>();
  let present = 0;
  for (const r of out.replay_results) {
    if (r.replay < 1 || r.replay > replays.length || seen.has(r.replay)) continue;
    seen.add(r.replay);
    if (r.verdict === 'present') present++;
  }
  return present;
}

function candidateFields(ctx: JobContext, c: Candidate): TicketFields {
  return { ...findingFields(ctx.db, c.finding, c.ticket.id), state: c.ticket.state, title: c.ticket.title };
}

export function makeClassifyHandler(deps: Stage1Deps = browserStage1): JobHandler {
  return {
    kind: 'classify',
    role: 'classify',
    implemented: true,
    timeoutMs: (ctx) => Math.max(10 * 60_000, CLASSIFY_BATCH * (ctx.config.crawl.replays * 60_000 + 3 * (ctx.config.harness.timeout_s.classify ?? 180) * 1000)),
    async handle(job, ctx) {
      const p = ctx.params as { findings?: string[] };
      const ids = (p.findings?.length ? p.findings : job.subject ? [job.subject] : []).slice(0, CLASSIFY_BATCH);
      const outcomes: FindingOutcome[] = [];
      for (const id of ids) {
        if (ctx.signal.aborted) break;
        outcomes.push(await classifyOne(ctx, deps, id));
      }
      const tickets = outcomes.filter((o) => o.result === 'ticket').length;
      const merged = outcomes.filter((o) => o.result === 'merged' || o.result === 'merged_exact').length;
      return { outcome: outcomes.some((o) => o.result !== 'skipped') ? 'done' : 'nothing_found',
        summary: `${ids.length} finding(s): ${tickets} new ticket(s), ${merged} merged, ` +
          `${outcomes.filter((o) => o.result === 'below_min').length} below ${ctx.config.crawl.triage_min_label}` };
    },
  };
}

export const classifyHandler: JobHandler = makeClassifyHandler();

export async function classifyOne(ctx: JobContext, deps: Stage1Deps, id: string): Promise<FindingOutcome> {
  const { db, board } = ctx;
  const f = db.repos.findings.get(id);
  if (!f) return { finding: id, result: 'skipped', reason: 'no such finding' };
  if (f.confidence_label || f.ticket_id) return { finding: id, result: 'skipped', reason: 'already classified' };

  // Exact fingerprint match: merge with no replays and no model call; the label is inherited.
  const known = f.fingerprint ? db.repos.fingerprints.get(f.fingerprint) : undefined;
  if (known?.ticket_id) {
    const ticket = db.repos.tickets.get(known.ticket_id)!;
    const primary = db.repos.findings.get(ticket.primary_finding_id);
    db.tx(() => {
      db.repos.findings.label(f.id, { label: (primary?.confidence_label as Label | null) ?? 'confirmed', replaysTotal: 0, replaysPresent: 0 });
      db.repos.findings.link(f.id, ticket.id);
      db.repos.fingerprints.record(f.fingerprint!, f.id);
      db.repos.audit.insert({ actor: ctx.actor, action: 'classify.merged_exact', subject: f.id, detail: { ticket: ticket.id } });
    });
    return { finding: id, result: 'merged_exact', ticket: ticket.id };
  }

  // Stage 1: replays.
  const total = ctx.config.crawl.replays;
  const replays: ReplayOutcome[] = [];
  if (total > 0) {
    const replayRun = db.repos.runs.start({ jobId: ctx.job.id, role: 'classify.replay', mode: f.id });
    try {
      for (let n = 1; n <= total; n++) replays.push(await deps.replay(ctx, f, n, replayRun));
      db.repos.runs.finish(replayRun, { outcome: 'done' });
    } catch (e) {
      db.repos.runs.finish(replayRun, { outcome: 'failed' });
      throw e;
    }
  }
  let present: number;
  if (total === 0) present = 0;
  else if (f.source === 'ai') present = await judge(ctx, ctx.job, f, replays);
  else present = replays.filter((r) => r.present).length;
  // crawl.replays: 0 turns proof off: the original sighting stands as confirmed.
  const label: Label = total === 0 ? 'confirmed' : labelFrom(present, total);
  const replayCounts = { label, replaysTotal: total, replaysPresent: present };

  if (LABEL_RANK[label] < LABEL_RANK[ctx.config.crawl.triage_min_label]) {
    db.tx(() => {
      db.repos.findings.label(f.id, replayCounts);
      if (f.fingerprint) db.repos.fingerprints.record(f.fingerprint, f.id);
      db.repos.audit.insert({ actor: ctx.actor, action: 'classify.below_min', subject: f.id,
        detail: { label, min: ctx.config.crawl.triage_min_label, present, total } });
    });
    return { finding: id, result: 'below_min', label };
  }

  // Stage 2: judge and dedupe against code-picked candidates.
  const rand = rng(hash(f.id));
  const cands = shuffled(pickCandidates(db, f), rand);
  const slots = { ...deploymentSlots(ctx.config, db),
    'notes.environment': notesFor(db, ctx.config, 'classify', accountRoleOf(ctx.config, ctx.job)).text };
  const me = findingFields(db, f, f.id, label);
  const first = await runRole(ctx, { role: 'classify', job: ctx.job, signal: ctx.signal, mode: 'dedupe',
    input: classifyInput(me, cands.map((c) => candidateFields(ctx, c)), slots) });
  if (first.outcome === 'failed' || first.outcome === 'timeout') throw new JobFailure(`classify run ${first.runId} ended ${first.outcome}`);
  const d = decisionOf(first);
  let reason: string;
  let decision: string = d?.decision ?? 'abstain';
  if (first.outcome === 'refused') { decision = 'abstain'; reason = `classifier refused (${first.envelope?.refusal?.code ?? 'no code'})`; }
  else if (!d) { decision = 'abstain'; reason = 'classifier returned no result'; }
  else if (d.confidence === 'low' && d.decision !== 'abstain') { decision = 'abstain'; reason = `low confidence ${d.decision}: ${d.what_would_settle_it ?? d.summary}`; }
  else reason = d.summary;

  if (d && decision === 'duplicate') {
    const target = cands.find((c) => c.ticket.id === d!.duplicate_of);
    if (!target) { decision = 'abstain'; reason = `duplicate_of ${d.duplicate_of ?? 'null'} is not one of the candidates`; }
    else {
      // Ask again with the two swapped and the candidate order reversed; merge only if both agree.
      const others = cands.filter((c) => c !== target).map((c) => candidateFields(ctx, c));
      const swapCands = [...others, { ...me, state: 'new' }].reverse();
      const swap = await runRole(ctx, { role: 'classify', job: ctx.job, signal: ctx.signal, mode: 'dedupe_swap',
        input: classifyInput(candidateFields(ctx, target), swapCands, slots) });
      if (swap.outcome === 'failed' || swap.outcome === 'timeout') throw new JobFailure(`classify swap run ${swap.runId} ended ${swap.outcome}`);
      const s = decisionOf(swap);
      if (s && s.decision === 'duplicate' && s.confidence !== 'low' && s.duplicate_of === f.id) {
        db.tx(() => {
          db.repos.findings.label(f.id, replayCounts);
          db.repos.findings.link(f.id, target.ticket.id);
          if (f.fingerprint) {
            const row = db.repos.fingerprints.record(f.fingerprint, f.id);
            if (!row.ticket_id) db.repos.fingerprints.setTicket(f.fingerprint, target.ticket.id);
          }
          db.repos.audit.insert({ actor: ctx.actor, action: 'classify.merged', subject: f.id,
            detail: { ticket: target.ticket.id, runs: [first.runId, swap.runId] } });
        });
        return { finding: id, result: 'merged', ticket: target.ticket.id };
      }
      decision = 'abstain';
      reason = `duplicate of ${target.ticket.id} not confirmed with the order swapped (swap answered ${s?.decision ?? swap.outcome}${
        s?.duplicate_of ? ` ${s.duplicate_of}` : ''})`;
    }
  }

  if (d && decision === 'archive') {
    const rejected = new Set(db.repos.verdicts.recent({ verdict: 'rejected', limit: 1000 }).map((v) => v.id));
    if (!d.archive_reason) { decision = 'abstain'; reason = 'archive without a reason code'; }
    else if (d.archive_reason === 'previously_rejected' && !d.cited_verdict_ids.some((v) => rejected.has(v))) {
      decision = 'abstain'; reason = 'archive as previously_rejected cites no rejected verdict';
    }
  }

  // A new ticket: (none) -> new -> triage | archived | needs_human.
  const to = decision === 'archive' ? 'archived' : decision === 'needs_design' ? 'needs_human' : 'triage';
  const why = decision === 'archive' ? `${d!.archive_reason}${d!.cited_verdict_ids.length ? ` (verdicts ${d!.cited_verdict_ids.join(', ')})` : ''}: ${reason}`
    : decision === 'needs_design' ? `needs a design call: ${d!.what_would_settle_it ?? reason}`
    : decision === 'promote' ? `promoted: ${reason}` : `classifier abstained: ${reason}`;
  let ticket!: TicketRow;
  db.tx(() => {
    ticket = board.create({ title: f.title, surface: f.surface, primaryFindingId: f.id, severity: d?.severity ?? f.severity,
      routeId: f.route_id }, ctx.actor, `${label} finding (${present}/${total} replays) with a new fingerprint`);
    db.repos.findings.label(f.id, replayCounts);
    db.repos.findings.link(f.id, ticket.id);
    if (f.fingerprint) { db.repos.fingerprints.record(f.fingerprint, f.id); db.repos.fingerprints.setTicket(f.fingerprint, ticket.id); }
    ticket = board.transition(ticket.id, to, ctx.actor, why.slice(0, 1000));
  });
  // Repro scripts are browser scripts: notification findings are re-checked by running their flow.
  if (label === 'confirmed' && to !== 'archived' && f.surface === 'ui') {
    try {
      const r = writeRepro(ctx, ticket.id, f, replays);
      db.repos.tickets.setReproScript(ticket.id, r.path);
      if (r.assertion.kind === 'none') {
        db.repos.audit.insert({ actor: ctx.actor, action: 'repro.replay_only', subject: ticket.id, detail: { reason: r.assertion.reason } });
      }
    } catch (e) {
      ctx.log.warn({ ticket: ticket.id, err: (e as Error).message }, 'repro script not written');
      db.repos.audit.insert({ actor: ctx.actor, action: 'repro.failed', subject: ticket.id, detail: { error: (e as Error).message } });
    }
  }
  return { finding: id, result: 'ticket', ticket: ticket.id, state: to, decision };
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
