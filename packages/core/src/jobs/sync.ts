// sync (technical design, "Job handlers"): tracker: push changed tickets, pull human moves and
// verdicts. With board.tracker = tracker-local (the default) the board is the tracker and there is
// no mirror. Pulled state moves are mapped through board.state_map (an external state that is
// already a TicketState name maps to itself) and applied through core/board as Gate 1 decisions
// (source 'tracker'), with the reason taken from the person's latest comment. A move the board
// does not allow is refused, audited, and the board's state is pushed back.
// Code host (M6): for each open fixer PR, getStatus. A merge moves the ticket in_review -> merged
// (and calls release_hook.onMerged); a new change request on an in_review PR starts a revise round
// while fix.revision_rounds allows, otherwise needs_human (design addendum 26).
import { enqueueRechecks } from './recheck.ts';
import type { ExternalChange, ReleaseHook, TicketState, TicketView, Tracker } from '@basset/plugin-api';
import { TICKET_STATES } from '@basset/plugin-api';
import { pluginsFor } from '../browser.ts';
import { iso } from '../clock.ts';
import { codeHostFor } from '../codehost.ts';
import { requestRevision } from './revise.ts';
import type { TicketRow } from '../db/rows.ts';
import type { CoreContext, JobHandler } from './types.ts';

export const SYNC_KEYS = { lastPush: 'sync:last_push', lastPull: 'sync:last_pull', lastPushViews: 'sync:last_push_views' } as const;

export function ticketView(ctx: CoreContext, t: TicketRow): TicketView {
  const f = ctx.db.repos.findings.get(t.primary_finding_id);
  const route = t.route_id ? ctx.db.repos.routes.get(t.route_id)?.path_template ?? null : null;
  const lines = [
    f ? `**${f.source} finding: ${f.kind}** (${f.confidence_label ?? 'unlabelled'}, ${f.replays_present} of ${f.replays_total} replays)` : '',
    f?.expected ? `Expected: ${f.expected}` : '',
    f ? `Observed: ${f.observed}` : '',
    route ? `Route: ${route}` : '',
    t.repro_script_uri ? 'A standalone repro script is stored with the ticket.' : '',
    `Basset ticket ${t.id} (deployment ${ctx.config.name}). Move it with the basset:<state> labels; decisions sync back to the board.`,
  ];
  return { id: t.id, title: t.title, state: t.state, severity: t.severity, surface: t.surface as TicketView['surface'], route, url: null,
    body: lines.filter(Boolean).join('\n\n') };
}

export function mapState(ctx: CoreContext, external: string): TicketState | null {
  const m = ctx.config.board.state_map[external];
  if (m) return m;
  return (TICKET_STATES as readonly string[]).includes(external) ? external as TicketState : null;
}

export interface SyncResult { pushed: number; applied: number; refused: number; comments: number }
export interface CodeHostSyncResult { checked: number; merged: number; revisions: number; needsHuman: number; closed: number }

/** Settings key: how many change-request reviews of a PR sync has already acted on. */
export const reviewsSeenKey = (prId: string) => `sync:pr:${prId}:changes_requested_seen`;

/** Pulls fixer PRs' reviews, CI and merges from the code host. Null when no fix or code host is configured. */
export async function runCodeHostSync(ctx: CoreContext, actor: string): Promise<CodeHostSyncResult | null> {
  if (!ctx.config.fix || !ctx.config.code_host) return null;
  const prs = (['verifying', 'ready', 'changes_requested'] as const).flatMap((state) => ctx.db.repos.prs.list({ state })).filter((p) => p.number !== null);
  const r: CodeHostSyncResult = { checked: 0, merged: 0, revisions: 0, needsHuman: 0, closed: 0 };
  if (!prs.length) return r;
  const host = await codeHostFor(ctx);
  for (const pr of prs) {
    const s = await host.getStatus(pr.repo, pr.number!);
    r.checked++;
    const t = ctx.db.repos.tickets.get(pr.ticket_id)!;
    if (s.state === 'merged') {
      ctx.db.repos.prs.update(pr.id, { state: 'merged', merged_at: s.mergedAt ?? iso(ctx.clock.now()), merge_sha: s.mergeSha ?? null });
      if (t.state === 'in_review') ctx.board.transition(t.id, 'merged', actor, `PR #${pr.number} merged`);
      else ctx.db.repos.audit.insert({ actor, action: 'sync.merged_outside_review', subject: t.id, detail: { pr: pr.id, ticket_state: t.state } });
      r.merged++;
      const rh = ctx.config.release_hook;
      if (rh?.plugin) {
        const hook = await (await pluginsFor(ctx)).create('releaseHook', rh.plugin, rh.options) as ReleaseHook;
        await hook.onMerged({ id: pr.id, ticketId: t.id, repo: pr.repo, number: pr.number, url: pr.url, headSha: pr.head_sha, mergedAt: s.mergedAt });
      }
      continue;
    }
    if (s.state === 'closed') {
      ctx.db.repos.prs.update(pr.id, { state: 'closed' });
      ctx.db.repos.audit.insert({ actor, action: 'sync.pr_closed', subject: t.id, detail: { pr: pr.id, ticket_state: t.state } });
      r.closed++;
      continue;
    }
    const requests = s.reviews.filter((x) => x.state === 'changes_requested');
    const seen = ctx.db.repos.settings.get<number>(reviewsSeenKey(pr.id)) ?? 0;
    if (requests.length > seen) {
      ctx.db.repos.settings.set(reviewsSeenKey(pr.id), requests.length);
      if (t.state !== 'in_review') {
        ctx.db.repos.audit.insert({ actor, action: 'sync.changes_requested_ignored', subject: t.id, detail: { pr: pr.id, ticket_state: t.state } });
        continue;
      }
      const fresh = requests.slice(seen);
      const feedback = s.reviews.filter((x) => x.body.trim()).map((x) => `Review by ${x.author} (${x.state}):\n${x.body}`).join('\n\n');
      const next = requestRevision(ctx, actor, pr, 'in_review', feedback, `changes requested by ${fresh.map((x) => x.author).join(', ')}`);
      if (next === 'revise') r.revisions++; else r.needsHuman++;
    }
  }
  return r;
}

/** Applies one pulled human state move to the board. Returns whether it changed the ticket. */
function applyMove(ctx: CoreContext, c: Extract<ExternalChange, { kind: 'state' }>, reasons: Map<string, string>): 'applied' | 'refused' | 'noop' {
  const t = ctx.db.repos.tickets.get(c.ticketId);
  const to = mapState(ctx, c.externalState);
  const audit = (action: string, detail: Record<string, unknown>) =>
    ctx.db.repos.audit.insert({ actor: c.actor, action, subject: c.ticketId, detail: { external: c.externalState, ...detail } });
  if (!t) { audit('sync.unknown_ticket', {}); return 'refused'; }
  if (!to) { audit('sync.unmapped', { hint: 'add it to board.state_map' }); return 'refused'; }
  if (to === t.state) return 'noop';
  if (!/^human:.+/.test(c.actor)) { audit('sync.refused', { reason: 'not a human actor' }); return 'refused'; }
  const reason = reasons.get(`${c.ticketId}|${c.actor}`) ?? `via tracker: ${c.externalState}`;
  try {
    if (to === 'ready_to_fix') ctx.board.decide(t.id, 'approve', { actor: c.actor, reason, source: 'tracker' });
    else if (to === 'wont_fix') ctx.board.decide(t.id, 'wontfix', { actor: c.actor, reason, source: 'tracker' });
    else if (to === 'archived' && t.state === 'triage') ctx.board.decide(t.id, 'reject', { actor: c.actor, reason, source: 'tracker' });
    else if (to === 'triage') ctx.board.reopen(t.id, c.actor, reason);
    else ctx.board.transition(t.id, to, c.actor, reason);
    return 'applied';
  } catch (e) {
    audit('sync.refused', { from: t.state, to, reason: (e as Error).message });
    return 'refused';
  }
}

export async function runSync(ctx: CoreContext): Promise<SyncResult | null> {
  const id = ctx.config.board.tracker;
  if (id === 'tracker-local') return null;
  const tracker = await (await pluginsFor(ctx)).create('tracker', id, ctx.config.board.tracker_options) as Tracker;
  const r: SyncResult = { pushed: 0, applied: 0, refused: 0, comments: 0 };
  const settings = ctx.db.repos.settings;
  const push = async (t: TicketRow) => {
    const { externalId, url } = await tracker.upsertTicket(JSON.parse(viewOf(t)) as TicketView);
    if (t.external_id !== externalId || t.external_url !== url || t.external_tracker !== id) {
      ctx.db.repos.tickets.setExternal(t.id, { tracker: id, externalId, url });
    }
    r.pushed++;
  };

  // Pull first, so a person's move is applied before the board's older state is pushed over it.
  const startedAt = iso(ctx.clock.now());
  const lastPull = settings.get<string>(SYNC_KEYS.lastPull);
  const since = lastPull ? new Date(lastPull) : new Date(Date.parse(startedAt) - 3600_000);
  const changes = await tracker.pullChanges(since);
  const reasons = new Map<string, string>();
  for (const c of changes) {
    if (c.kind === 'comment') {
      reasons.set(`${c.ticketId}|${c.actor}`, c.body.slice(0, 1000));
      ctx.db.repos.audit.insert({ actor: c.actor, action: 'sync.comment', subject: c.ticketId, detail: { at: c.at, body: c.body.slice(0, 2000) } });
      r.comments++;
    } else if (c.kind === 'verdict') {
      ctx.db.repos.audit.insert({ actor: c.actor, action: 'sync.verdict_ignored', subject: c.ticketId,
        detail: { verdict: c.verdict, reason: 'verdicts arrive as state moves' } });
    }
  }
  const refusedTickets = new Set<string>();
  for (const c of changes) {
    if (c.kind !== 'state') continue;
    const out = applyMove(ctx, c, reasons);
    if (out === 'applied') r.applied++;
    if (out === 'refused') { r.refused++; refusedTickets.add(c.ticketId); }
  }
  settings.set(SYNC_KEYS.lastPull, startedAt);

  // The push watermark is inclusive: updated_at is millisecond-grained, so a ticket can change in the
  // same millisecond as the newest one already pushed (even that same ticket). The views pushed at the
  // watermark are remembered, and a ticket at the watermark is skipped only while its view is unchanged.
  const lastPush = settings.get<string>(SYNC_KEYS.lastPush);
  const atMark = settings.get<Record<string, string>>(SYNC_KEYS.lastPushViews) ?? {};
  const views = new Map<string, string>();
  const viewOf = (t: TicketRow) => views.get(t.id) ?? views.set(t.id, JSON.stringify(ticketView(ctx, t))).get(t.id)!;
  const changed = ctx.db.repos.tickets.changedSince(lastPush)
    .filter((t) => !(t.updated_at === lastPush && atMark[t.id] === viewOf(t)));
  for (const t of changed) await push(t);
  for (const tid of refusedTickets) {
    const t = ctx.db.repos.tickets.get(tid);
    if (t && !changed.some((x) => x.id === tid)) await push(t);     // put the board's state back on the mirror
  }
  const newest = changed.at(-1)?.updated_at;
  if (newest) {
    const pushedAtNewest = Object.fromEntries(changed.filter((t) => t.updated_at === newest).map((t) => [t.id, viewOf(t)]));
    settings.set(SYNC_KEYS.lastPush, newest);
    settings.set(SYNC_KEYS.lastPushViews, newest === lastPush ? { ...atMark, ...pushedAtNewest } : pushedAtNewest);
  }
  return r;
}

export const syncHandler: JobHandler = {
  kind: 'sync',
  implemented: true,
  async handle(_job, ctx) {
    const c = await runCodeHostSync(ctx, ctx.actor);
    const r = await runSync(ctx);
    // recheck: merged PRs whose merge SHA is now deployed (design addendum 41).
    const rechecks = await enqueueRechecks(ctx, ctx.actor);
    const parts = [
      r ? `pushed ${r.pushed}, applied ${r.applied} human move(s), refused ${r.refused}, ${r.comments} comment(s)`
        : 'board.tracker is tracker-local: the board is the tracker, nothing to mirror',
      ...(c ? [`code host: ${c.checked} PR(s) checked, ${c.merged} merged, ${c.revisions} revise round(s), ${c.needsHuman} to needs_human, ${c.closed} closed`] : []),
      ...(rechecks.length ? [`recheck queued for ${rechecks.length} deployed merge(s)`] : []),
    ];
    const did = (r ? r.pushed + r.applied + r.comments : 0) + (c ? c.merged + c.revisions + c.needsHuman + c.closed : 0) + rechecks.length;
    return { outcome: did ? 'done' : 'nothing_found', summary: parts.join('; ') };
  },
};
