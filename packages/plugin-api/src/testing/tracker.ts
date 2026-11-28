// Tracker contract: upsert is idempotent by ticket id, pullChanges returns human state moves
// mapped through state_map, and comments round-trip.
import { describe, expect, it } from 'vitest';
import type { Tracker } from '../interfaces.ts';
import type { TicketState, TicketView } from '../types.ts';
import { TICKET_STATES } from '../types.ts';

export interface TrackerHarness {
  tracker: Tracker;
  /** The deployment's board.state_map for this tracker (external state name -> TicketState). */
  stateMap: Record<string, TicketState>;
  /** An external state a human would set to approve a ticket (must map to ready_to_fix). */
  approveState: string;
  /** Simulates a person moving the item in the tracker's own UI. */
  humanMove(externalId: string, externalState: string, login: string): Promise<void>;
  /** Simulates a person commenting in the tracker's own UI. */
  humanComment(externalId: string, body: string, login: string): Promise<void>;
  /** Every comment body on the item, as the tracker stores it. */
  comments(externalId: string): Promise<string[]>;
  cleanup?(): Promise<void>;
}

const view = (id: string, over: Partial<TicketView> = {}): TicketView => ({
  id, title: 'Display name says Saved but reverts', state: 'triage', severity: 'major', surface: 'ui', route: '/settings', url: null,
  body: 'Observed: the old name is back after reload.', ...over,
});

export function describeTrackerContract(name: string, factory: () => Promise<TrackerHarness>): void {
  describe(`Tracker contract: ${name}`, () => {
    it('upsert is idempotent by ticket id', async () => {
      const h = await factory();
      try {
        const a = await h.tracker.upsertTicket(view('T-contract-1'));
        const b = await h.tracker.upsertTicket(view('T-contract-1'));
        const c = await h.tracker.upsertTicket(view('T-contract-1', { title: 'Renamed', state: 'ready_to_fix' }));
        expect(a.externalId).toBeTruthy();
        expect(b).toEqual(a);
        expect(c.externalId).toBe(a.externalId);
        const other = await h.tracker.upsertTicket(view('T-contract-2'));
        expect(other.externalId).not.toBe(a.externalId);
      } finally { await h.cleanup?.(); }
    });

    it('pullChanges returns human state moves, mapped through state_map, and not its own writes', async () => {
      const h = await factory();
      try {
        const since = new Date(Date.now() - 1000);
        const { externalId } = await h.tracker.upsertTicket(view('T-contract-3'));
        await h.tracker.upsertTicket(view('T-contract-3', { state: 'needs_human' }));       // the plugin's own write
        expect((await h.tracker.pullChanges(since)).filter((c) => c.kind === 'state')).toEqual([]);
        await h.humanMove(externalId, h.approveState, 'alice');
        const moves = (await h.tracker.pullChanges(since)).filter((c) => c.kind === 'state');
        expect(moves).toHaveLength(1);
        const m = moves[0]!;
        expect(m).toMatchObject({ kind: 'state', ticketId: 'T-contract-3', actor: 'human:alice' });
        if (m.kind !== 'state') throw new Error('unreachable');
        const mapped = h.stateMap[m.externalState] ?? (TICKET_STATES as readonly string[]).find((s) => s === m.externalState);
        expect(mapped).toBe('ready_to_fix');
        expect(Number.isNaN(Date.parse(m.at))).toBe(false);
        expect(await h.tracker.pullChanges(new Date(Date.now() + 60_000))).toEqual([]);
      } finally { await h.cleanup?.(); }
    });

    it('comments round-trip', async () => {
      const h = await factory();
      try {
        const since = new Date(Date.now() - 1000);
        const { externalId } = await h.tracker.upsertTicket(view('T-contract-4'));
        await h.tracker.comment(externalId, 'Basset: verification passed.');
        expect(await h.comments(externalId)).toContain('Basset: verification passed.');
        await h.humanComment(externalId, 'This is intended; see the pricing doc.', 'bob');
        const cs = (await h.tracker.pullChanges(since)).filter((c) => c.kind === 'comment');
        expect(cs).toEqual([expect.objectContaining({ kind: 'comment', ticketId: 'T-contract-4', actor: 'human:bob',
          body: 'This is intended; see the pricing doc.' })]);
      } finally { await h.cleanup?.(); }
    });
  });
}
