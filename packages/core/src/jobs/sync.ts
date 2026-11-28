// sync (technical design, "Job handlers"): tracker: push changed tickets, pull human moves and
// verdicts. With board.tracker = tracker-local (the default) the board is the tracker and there is
// no mirror. Pulled state moves are mapped through board.state_map (an external state that is
// already a TicketState name maps to itself) and applied through core/board as Gate 1 decisions
// (source 'tracker'), with the reason taken from the person's latest comment. A move the board
// does not allow is refused, audited, and the board's state is pushed back. (Code host sync: M6.)
import type { ExternalChange, TicketState, TicketView, Tracker } from '@basset/plugin-api';
import { TICKET_STATES } from '@basset/plugin-api';
import { pluginsFor } from '../browser.ts';
import { iso } from '../clock.ts';
import type { TicketRow } from '../db/rows.ts';
import type { CoreContext, JobHandler } from './types.ts';

export const SYNC_KEYS = { lastPush: 'sync:last_push', lastPull: 'sync:last_pull' } as const;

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
    const { externalId, url } = await tracker.upsertTicket(ticketView(ctx, t));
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

  const lastPush = settings.get<string>(SYNC_KEYS.lastPush);
  const changed = ctx.db.repos.tickets.changedSince(lastPush);
  for (const t of changed) await push(t);
  for (const tid of refusedTickets) {
    const t = ctx.db.repos.tickets.get(tid);
    if (t && !changed.some((x) => x.id === tid)) await push(t);     // put the board's state back on the mirror
  }
  const newest = changed.at(-1)?.updated_at;
  if (newest) settings.set(SYNC_KEYS.lastPush, newest);
  return r;
}

export const syncHandler: JobHandler = {
  kind: 'sync',
  implemented: true,
  async handle(_job, ctx) {
    const r = await runSync(ctx);
    if (!r) return { outcome: 'nothing_found', summary: 'board.tracker is tracker-local: the board is the tracker, nothing to mirror' };
    return { outcome: r.pushed + r.applied + r.comments ? 'done' : 'nothing_found',
      summary: `pushed ${r.pushed}, applied ${r.applied} human move(s), refused ${r.refused}, ${r.comments} comment(s)` };
  },
};
