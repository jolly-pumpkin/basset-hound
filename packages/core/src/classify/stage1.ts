// Classify stage 1, confirm (technical design, "Job handlers": classify): replay each finding
// crawl.replays times in fresh contexts and collect new evidence. Hard-signal and probe findings are
// labelled by recurrence alone (the same fingerprint appears again); AI findings go to the confirm
// judge with the replays. Replays reuse the configured account in a fresh context (design addendum
// 19: Basset does not provision accounts).
import { citedSelector, PROBE_KINDS, replaySteps, runProbe, type ProbeKind, type RawFinding, type Step } from '@basset/browser';
import { openBrowserJob } from '../browser.ts';
import { iso } from '../clock.ts';
import { notifySinks, runFlow } from '../jobs/crawl-notify.ts';
import { ensureSmsWebhook } from '../notify-runtime.ts';
import { SMS_SINK } from '../sms-webhook.ts';
import type { FindingRow } from '../db/rows.ts';
import { fingerprint } from '../fingerprint.ts';
import type { JobContext } from '../jobs/types.ts';
import { templatePath } from '../routes.ts';

export interface ReplayOutcome {
  /** true/false for signal and probe findings (recurrence); null for AI findings (the judge decides). */
  present: boolean | null;
  evidenceIds: string[];
  console: string[];
  network: string[];
  dom: string;
  citedText: string | null;
  note: string | null;
  /** The recurring signal or probe finding, when present (its signature feeds the repro assertion). */
  match: RawFinding | null;
}

export interface Stage1Deps {
  /** Replays finding `f` once (replay number n, 1-based); evidence is written on run `runId`. */
  replay(ctx: JobContext, f: FindingRow, n: number, runId: string): Promise<ReplayOutcome>;
}

export function rawFingerprint(r: RawFinding): string {
  return fingerprint({ surface: 'ui', routeTemplate: templatePath(r.path), kind: r.kind, signatureType: r.signatureType, signature: r.signature });
}

/** The pinned flow a probe finding came from (its probe.timing run's mode is the flow id). */
export function flowFor(ctx: JobContext, f: FindingRow): { id: string; start: string; task?: string } {
  const run = ctx.db.repos.runs.get(f.run_id);
  const route = f.route_id ? ctx.db.repos.routes.get(f.route_id)?.path_template : undefined;
  const flows = ctx.config.discovery.pinned_flows;
  return flows.find((x) => x.id === run?.mode) ?? flows.find((x) => x.start === route) ?? { id: run?.mode ?? 'flow', start: route ?? '/' };
}

export function stepsOf(ctx: JobContext, f: FindingRow): Step[] {
  const steps = (JSON.parse(f.repro_steps) as unknown[]).filter((s): s is Step => !!s && typeof s === 'object' && 'action' in (s as object));
  if (steps.length) return steps;
  const route = f.route_id ? ctx.db.repos.routes.get(f.route_id)?.path_template ?? '/' : '/';
  return [{ n: 1, action: 'navigate', target: route, url: new URL(route, ctx.config.target.base_url).href, at: new Date().toISOString() }];
}

function accountFor(ctx: JobContext, f: FindingRow): string | null {
  // The finding's job ran as an account; crawl.ui and probe.timing record it in params.
  const run = ctx.db.repos.runs.get(f.run_id);
  const job = run ? ctx.db.repos.jobs.get(run.job_id) : undefined;
  const p = job ? JSON.parse(job.params) as { account?: string } : {};
  return p.account ?? null;
}

/**
 * Notification findings replay by running their flow again (trigger, capture, checks; no model, no
 * findings stored): present when the same check fingerprint recurs. AI notification findings get
 * the new messages' text for the confirm judge.
 */
async function replayNotification(ctx: JobContext, f: FindingRow, n: number, runId: string): Promise<ReplayOutcome> {
  const flowId = ctx.db.repos.runs.get(f.run_id)?.mode;
  const flow = ctx.config.notifications.flows.find((x) => x.id === flowId);
  const none = (note: string): ReplayOutcome => ({ present: f.source === 'ai' ? null : false, evidenceIds: [], console: [], network: [], dom: '', citedText: null, note, match: null });
  if (!flow) return none(`no notification flow '${flowId ?? ''}' to replay`);
  const sinks = await notifySinks(ctx);
  if (sinks.smsId === SMS_SINK && flow.expect.some((e) => e.channel === 'sms')) await ensureSmsWebhook(ctx);
  const r = await runFlow(ctx, flow, sinks, iso(), { store: false, ai: false, runId });
  return { present: f.source === 'ai' ? null : r.fingerprints.includes(f.fingerprint ?? ''), evidenceIds: r.evidenceIds, console: [], network: [],
    dom: r.texts.join('\n---\n').slice(0, 4000), citedText: null, note: `replay ${n} of flow ${flow.id}: ${r.messages} message(s)`, match: null };
}

/** The default stage 1: real replays in fresh browser contexts (notification findings re-run their flow). */
export const browserStage1: Stage1Deps = {
  async replay(ctx, f, n, runId) {
    if (f.surface !== 'ui') return replayNotification(ctx, f, n, runId);
    const bj = await openBrowserJob(ctx, { runId, actor: ctx.actor, accountId: accountFor(ctx, f), record: false });
    try {
      if (f.source === 'probe' && (PROBE_KINDS as readonly string[]).includes(f.kind)) {
        const found = await runProbe(f.kind as ProbeKind, { context: bj.job.context, page: bj.job.page, guard: bj.guard,
          evidence: bj.session.evidence, account: bj.account }, flowFor(ctx, f));
        const match = found.find((r) => rawFingerprint(r) === f.fingerprint) ?? null;
        return { present: !!match, evidenceIds: match?.evidenceIds ?? [], console: [], network: [], dom: '', citedText: null,
          note: match ? null : `probe ${f.kind} did not flag the same control (replay ${n})`, match };
      }
      const steps = stepsOf(ctx, f);
      const r = await replaySteps(steps, { session: bj.session, hub: bj.hub },
        { citedSelector: f.source === 'ai' ? citedSelector(steps) : null, label: `replay ${n} of finding ${f.id}` });
      const match = f.source === 'signal' ? r.signals.find((s) => rawFingerprint(s) === f.fingerprint) ?? null : null;
      return {
        present: f.source === 'signal' ? !!match : null,
        evidenceIds: [...r.evidenceIds, ...(match?.evidenceIds ?? [])], console: r.console, network: r.network,
        dom: r.dom.slice(0, 4000), citedText: r.citedText, note: r.error, match,
      };
    } finally {
      await bj.close();
    }
  },
};

/** all present = confirmed, some = flaky, none = unconfirmed. */
export function labelFrom(present: number, total: number): 'confirmed' | 'flaky' | 'unconfirmed' {
  if (total > 0 && present === total) return 'confirmed';
  return present > 0 ? 'flaky' : 'unconfirmed';
}

export const LABEL_RANK = { unconfirmed: 0, flaky: 1, confirmed: 2 } as const;
