import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TICKET_STATES, type TicketState } from '@basset/plugin-api';
import { Board, findRule, TRANSITIONS, TransitionError } from '../src/index.ts';
import { classifyActor, seedFinding, testContext } from './helpers.ts';

// The table from the technical design plus addendum 5 (reopen wont_fix/archived),
// restated independently of board.ts.
const DESIGN: Record<TicketState, { to: TicketState[]; by: 'job' | 'human' }> = {
  new: { to: ['triage', 'archived', 'needs_human'], by: 'job' },
  triage: { to: ['ready_to_fix', 'wont_fix', 'archived'], by: 'human' },
  ready_to_fix: { to: ['fixing'], by: 'job' },
  fixing: { to: ['verifying', 'needs_human'], by: 'job' },
  verifying: { to: ['in_review', 'fixing', 'needs_human'], by: 'job' },
  in_review: { to: ['fixing', 'merged', 'needs_human'], by: 'job' },
  needs_human: { to: ['triage', 'ready_to_fix', 'wont_fix'], by: 'human' },
  merged: { to: [], by: 'job' },
  archived: { to: ['triage'], by: 'human' },
  wont_fix: { to: ['triage'], by: 'human' },
};

describe('ticket state machine', () => {
  let ctx: ReturnType<typeof testContext>;
  let board: Board;
  beforeAll(() => { ctx = testContext(); board = new Board(ctx.db); });
  afterAll(() => ctx.cleanup());

  /** A ticket forced into `state` directly, bypassing the board (test setup only). */
  function ticketIn(state: TicketState): string {
    const t = board.create({ title: `in ${state}`, surface: 'ui', primaryFindingId: seedFinding(ctx) }, classifyActor(ctx));
    ctx.db.run('UPDATE tickets SET state = :s WHERE id = :id', { s: state, id: t.id });
    return t.id;
  }

  it('board.ts encodes exactly the design table', () => {
    const fromCode = TRANSITIONS.map((r) => `${r.from}>${r.to}:${r.actor}`).sort();
    const fromDesign = Object.entries(DESIGN).flatMap(([f, { to, by }]) => to.map((t) => `${f}>${t}:${by}`)).sort();
    expect(fromCode).toEqual(fromDesign);
  });

  const pairs = TICKET_STATES.flatMap((from) => TICKET_STATES.map((to) => [from, to] as const));
  it.each(pairs)('%s -> %s', (from, to) => {
    const id = ticketIn(from);
    const allowed = DESIGN[from].to.includes(to);
    const actor = DESIGN[from].by === 'human' ? 'human:alice' : 'job:01TEST';
    const wrongActor = DESIGN[from].by === 'human' ? 'job:01TEST' : 'human:alice';
    const eventsBefore = ctx.db.repos.tickets.events(id).length;
    if (allowed) {
      expect(() => board.transition(id, to, wrongActor, 'reason')).toThrow(TransitionError);
      const after = board.transition(id, to, actor, 'reason');
      expect(after.state).toBe(to);
      const events = ctx.db.repos.tickets.events(id);
      expect(events).toHaveLength(eventsBefore + 1);
      expect(events.at(-1)).toMatchObject({ from_state: from, to_state: to, actor, reason: 'reason' });
    } else {
      expect(() => board.transition(id, to, actor, 'reason')).toThrow(TransitionError);
      expect(board.get(id).state).toBe(from);
      expect(ctx.db.repos.tickets.events(id)).toHaveLength(eventsBefore);
    }
  });

  it('creating a ticket writes the (none) -> new event and requires a classify job actor', () => {
    const actor = classifyActor(ctx);
    const t = board.create({ title: 'x', surface: 'ui', primaryFindingId: seedFinding(ctx) }, actor);
    expect(t.state).toBe('new');
    expect(ctx.db.repos.tickets.events(t.id)[0]).toMatchObject({ from_state: null, to_state: 'new', actor });
    const other = ctx.queue.enqueue({ kind: 'crawl.ui', dedupeKey: `x:${Math.random()}`, createdBy: 'test' }).job;
    for (const bad of ['human:alice', 'job:no-such-job', `job:${other.id}`, 'scheduler']) {
      expect(() => board.create({ title: 'x', surface: 'ui', primaryFindingId: seedFinding(ctx) }, bad)).toThrow(TransitionError);
    }
  });

  it('archiving from new requires a reason', () => {
    const id = ticketIn('new');
    expect(() => board.transition(id, 'archived', 'job:c')).toThrow(/requires a reason/);
    expect(board.transition(id, 'archived', 'job:c', 'DECOY').state).toBe('archived');
  });

  it('rejects malformed actors', () => {
    const id = ticketIn('triage');
    expect(() => board.transition(id, 'ready_to_fix', 'alice')).toThrow(/job:<id> or human:<name>/);
  });

  it('Gate 1 decisions write a verdict and a transition together', () => {
    const id = ticketIn('triage');
    board.decide(id, 'approve', { actor: 'human:alice' });
    expect(board.get(id).state).toBe('ready_to_fix');
    expect(ctx.db.repos.tickets.verdicts(id)).toMatchObject([{ verdict: 'accepted', decided_by: 'human:alice', source: 'cli' }]);

    const other = ticketIn('triage');
    expect(() => board.decide(other, 'reject', { actor: 'human:alice' })).toThrow(/--reason/);
    const dup = ticketIn('triage');
    board.decide(dup, 'dup', { actor: 'human:alice', duplicateOf: id });
    expect(board.get(dup)).toMatchObject({ state: 'archived', duplicate_of: id });

    const fixing = ticketIn('fixing');
    expect(() => board.decide(fixing, 'approve', { actor: 'human:alice' })).toThrow(TransitionError);
    expect(ctx.db.repos.tickets.verdicts(fixing)).toHaveLength(0);
  });

  it('reopen moves needs_human, wont_fix and archived back to triage', () => {
    expect(board.reopen(ticketIn('needs_human'), 'human:alice', null).state).toBe('triage');
    for (const s of ['wont_fix', 'archived'] as const) {
      const id = ticketIn(s);
      expect(() => board.reopen(id, 'human:alice', null)).toThrow(/needs --reason/);
      expect(() => board.reopen(id, 'job:x', 'r')).toThrow(TransitionError);
      expect(board.reopen(id, 'human:alice', 'customer reported it again').state).toBe('triage');
    }
    expect(() => board.reopen(ticketIn('merged'), 'human:alice', 'r')).toThrow(TransitionError);
    expect(findRule('merged', 'triage')).toBeUndefined();
  });
});
