// Ticket state machine. The only code that changes tickets.state; anything else is rejected.
// Every transition writes a ticket_events row with actor (job:<id> or human:<name>) and reason.
import type { TicketState, Verdict } from '@basset/plugin-api';
import { iso } from './clock.ts';
import type { Db, TicketRow } from './db/index.ts';
import { TransitionError, UserError } from './errors.ts';
import { ulid } from './ids.ts';

export type ActorKind = 'job' | 'human';

export interface TransitionRule { from: TicketState; to: TicketState; actor: ActorKind; requiresReason?: boolean }

/** The transition table from the technical design ("Ticket state machine"). */
export const TRANSITIONS: readonly TransitionRule[] = [
  // classify (archive only with a reason code)
  { from: 'new', to: 'triage', actor: 'job' },
  { from: 'new', to: 'archived', actor: 'job', requiresReason: true },
  { from: 'new', to: 'needs_human', actor: 'job' },
  // Human, Gate 1
  { from: 'triage', to: 'ready_to_fix', actor: 'human' },
  { from: 'triage', to: 'wont_fix', actor: 'human' },
  { from: 'triage', to: 'archived', actor: 'human' },
  // fix job claim
  { from: 'ready_to_fix', to: 'fixing', actor: 'job' },
  // fix result (PR opened, or refusal)
  { from: 'fixing', to: 'verifying', actor: 'job' },
  { from: 'fixing', to: 'needs_human', actor: 'job' },
  // verify (pass, first failure, second failure)
  { from: 'verifying', to: 'in_review', actor: 'job' },
  { from: 'verifying', to: 'fixing', actor: 'job' },
  { from: 'verifying', to: 'needs_human', actor: 'job' },
  // code host sync (changes requested once, merged, second change request)
  { from: 'in_review', to: 'fixing', actor: 'job' },
  { from: 'in_review', to: 'merged', actor: 'job' },
  { from: 'in_review', to: 'needs_human', actor: 'job' },
  // Human
  { from: 'needs_human', to: 'triage', actor: 'human' },
  { from: 'needs_human', to: 'ready_to_fix', actor: 'human' },
  { from: 'needs_human', to: 'wont_fix', actor: 'human' },
  // Design addendum 5 (docs/architecture.md): humans may reopen wont_fix and archived tickets.
  { from: 'wont_fix', to: 'triage', actor: 'human', requiresReason: true },
  { from: 'archived', to: 'triage', actor: 'human', requiresReason: true },
];

/** Job kinds whose jobs may create tickets ((none) -> new). */
// recheck opens a new ticket when a merged fix's bug is still present (design addenda 5 and 11).
export const TICKET_CREATORS: readonly string[] = ['classify', 'recheck'];

export const REOPENABLE: readonly TicketState[] = ['needs_human', 'wont_fix', 'archived'];

export function findRule(from: TicketState, to: TicketState): TransitionRule | undefined {
  return TRANSITIONS.find((r) => r.from === from && r.to === to);
}

export function actorKind(actor: string): ActorKind | null {
  if (/^job:.+/.test(actor)) return 'job';
  if (/^human:.+/.test(actor)) return 'human';
  return null;
}

export interface NewTicket {
  title: string; surface: 'ui' | 'email' | 'sms'; primaryFindingId: string;
  severity?: string | null; routeId?: string | null;
  /** recheck: the merged ticket whose bug is still present. */
  regressionOf?: string | null;
}

export class Board {
  readonly #db: Db;
  constructor(db: Db) { this.#db = db; }

  get(id: string): TicketRow {
    const t = this.#db.repos.tickets.get(id);
    if (!t) throw new UserError(`No ticket ${id}`);
    return t;
  }

  /**
   * (none) -> new: only a classify job creates tickets, and a recheck job opens one linked to a
   * merged ticket whose bug is still present (design addenda 5 and 11).
   */
  create(t: NewTicket, actor: string, reason = 'confirmed finding with a new fingerprint'): TicketRow {
    const jobId = actorKind(actor) === 'job' ? actor.slice('job:'.length) : null;
    const kind = jobId ? this.#db.repos.jobs.get(jobId)?.kind : undefined;
    if (!TICKET_CREATORS.includes(kind ?? '')) {
      throw new TransitionError(`Only a classify or recheck job creates tickets (actor ${actor}${jobId ? `, job kind ${kind ?? 'unknown'}` : ''})`);
    }
    const id = ulid();
    const at = iso();
    this.#db.tx(() => {
      this.#db.run(`INSERT INTO tickets (id, title, state, severity, surface, route_id, primary_finding_id, regression_of, created_at, updated_at)
        VALUES (:id, :title, 'new', :severity, :surface, :route, :finding, :regression, :at, :at)`, {
        id, title: t.title, severity: t.severity ?? null, surface: t.surface, route: t.routeId ?? null,
        finding: t.primaryFindingId, regression: t.regressionOf ?? null, at,
      });
      this.#event(id, null, 'new', actor, reason, at);
    });
    return this.get(id);
  }

  /** Moves a ticket along an allowed edge. Throws TransitionError for anything else. */
  transition(id: string, to: TicketState, actor: string, reason: string | null = null,
    extra: { duplicateOf?: string } = {}): TicketRow {
    const kind = actorKind(actor);
    if (!kind) throw new TransitionError(`Actor must be job:<id> or human:<name>, got '${actor}'`);
    this.#db.tx(() => {
      const t = this.#db.repos.tickets.get(id);
      if (!t) throw new UserError(`No ticket ${id}`);
      const rule = findRule(t.state, to);
      if (!rule) throw new TransitionError(`Transition ${t.state} -> ${to} is not allowed (ticket ${id})`);
      if (rule.actor !== kind) {
        throw new TransitionError(`Transition ${t.state} -> ${to} is made by a ${rule.actor}, not ${actor}`);
      }
      if (rule.requiresReason && !reason) {
        throw new TransitionError(`Transition ${t.state} -> ${to} requires a reason`);
      }
      const at = iso();
      const changed = this.#db.run(
        `UPDATE tickets SET state = :to, updated_at = :at, duplicate_of = COALESCE(:dup, duplicate_of)
         WHERE id = :id AND state = :from`,
        { id, to, from: t.state, at, dup: extra.duplicateOf ?? null });
      if (changed.changes !== 1) throw new TransitionError(`Ticket ${id} changed concurrently`);
      this.#event(id, t.state, to, actor, reason, at);
      this.#db.repos.audit.insert({ actor, action: 'ticket.transition', subject: id,
        detail: { from: t.state, to, reason } });
    });
    return this.get(id);
  }

  /** Gate 1 decision: writes a verdict and the matching transition, atomically. */
  decide(id: string, action: 'approve' | 'reject' | 'wontfix' | 'dup', opts: {
    actor: string; reason?: string | null; duplicateOf?: string; source?: 'cli' | 'ui' | 'tracker';
  }): TicketRow {
    if (actorKind(opts.actor) !== 'human') throw new TransitionError('Gate 1 decisions are made by humans');
    const map: Record<typeof action, { verdict: Verdict; to: TicketState }> = {
      approve: { verdict: 'accepted', to: 'ready_to_fix' },
      reject: { verdict: 'rejected', to: 'archived' },
      wontfix: { verdict: 'wont_fix', to: 'wont_fix' },
      dup: { verdict: 'duplicate', to: 'archived' },
    };
    const { verdict, to } = map[action];
    if (action === 'reject' && !opts.reason) throw new UserError('reject needs --reason (why it is a false positive)');
    if (action === 'dup') {
      if (!opts.duplicateOf) throw new UserError('dup needs the id of the ticket it duplicates');
      if (opts.duplicateOf === id) throw new UserError('A ticket cannot duplicate itself');
      this.get(opts.duplicateOf);
    }
    const reason = opts.reason ?? (action === 'dup' ? `duplicate of ${opts.duplicateOf}` : action);
    return this.#db.tx(() => {
      const before = this.get(id);
      if (!findRule(before.state, to)) throw new TransitionError(`Cannot ${action} a ticket in ${before.state}`);
      const after = this.transition(id, to, opts.actor, reason, { duplicateOf: opts.duplicateOf });
      this.#db.run(`INSERT INTO verdicts (id, ticket_id, verdict, reason, decided_by, source, created_at)
        VALUES (:id, :ticket, :verdict, :reason, :by, :source, :at)`, {
        id: ulid(), ticket: id, verdict, reason, by: opts.actor, source: opts.source ?? 'cli', at: iso(),
      });
      return after;
    });
  }

  /** needs_human | wont_fix | archived -> triage: send a ticket back to Gate 1. */
  reopen(id: string, actor: string, reason: string | null): TicketRow {
    const t = this.get(id);
    if (!REOPENABLE.includes(t.state)) {
      throw new TransitionError(`Only tickets in ${REOPENABLE.join(', ')} can be reopened to triage (ticket is ${t.state})`);
    }
    if (t.state !== 'needs_human' && !reason) {
      throw new UserError(`reopening a ${t.state} ticket needs --reason`);
    }
    return this.transition(id, 'triage', actor, reason ?? 'reopened');
  }

  #event(ticketId: string, from: TicketState | null, to: TicketState, actor: string, reason: string | null, at: string) {
    this.#db.run(`INSERT INTO ticket_events (id, ticket_id, from_state, to_state, actor, reason, created_at)
      VALUES (:id, :ticket, :from, :to, :actor, :reason, :at)`,
    { id: ulid(), ticket: ticketId, from, to, actor, reason, at });
  }
}
