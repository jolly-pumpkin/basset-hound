// sync: the board is pushed to the tracker mirror, and people's moves come back as Gate 1
// decisions through core/board (source tracker), with reasons from their comments.
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createContext, runSync, SYNC_KEYS, type CoreContext } from '../src/index.ts';
import { memoryTracker } from './fixtures/memory-tracker.ts';
import { classifyActor, seedFinding, silentLog, testConfig, tmpDir } from './helpers.ts';

function ctxWithTracker(stateMap: Record<string, string> = {}): CoreContext & { cleanup: () => void } {
  const { dir, cleanup } = tmpDir();
  const config = testConfig({ db: join(dir, 'basset.db'), plugins: ['@basset/plugins-oss', join(import.meta.dirname, 'fixtures', 'memory-tracker.ts')],
    board: { tracker: 'tracker-memory', state_map: stateMap } });
  const ctx = createContext(config, { log: silentLog(), runner: 'local', baseDir: dir });
  const g = memoryTracker(); g.items.clear(); g.changes.length = 0; g.comments.length = 0;
  return { ...ctx, cleanup: () => { ctx.db.close(); cleanup(); } };
}

function triageTicket(ctx: CoreContext, title = 'Saved but reverts'): string {
  const actor = classifyActor(ctx);
  const t = ctx.board.create({ title, surface: 'ui', primaryFindingId: seedFinding(ctx) }, actor);
  return ctx.board.transition(t.id, 'triage', actor).id;
}

const at = (ms = 0) => new Date(Date.now() + ms).toISOString();

describe('sync', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('tracker-local: nothing to mirror', async () => {
    const { dir, cleanup } = tmpDir(); cleanups.push(cleanup);
    const ctx = createContext(testConfig({ db: join(dir, 'basset.db') }), { log: silentLog(), runner: 'local', baseDir: dir });
    cleanups.push(() => ctx.db.close());
    expect(await runSync(ctx)).toBeNull();
  });

  it('pushes changed tickets once and records the mirror', async () => {
    const ctx = ctxWithTracker(); cleanups.push(ctx.cleanup);
    const id = triageTicket(ctx);
    expect(await runSync(ctx)).toMatchObject({ pushed: 1 });
    expect(memoryTracker().items.get(id)).toMatchObject({ state: 'triage', title: 'Saved but reverts' });
    expect(ctx.db.repos.tickets.get(id)).toMatchObject({ external_tracker: 'tracker-memory', external_id: '1', external_url: 'memory://1' });
    expect(await runSync(ctx)).toMatchObject({ pushed: 0 });           // nothing changed since
  });

  it('pushes a ticket that changed in the same millisecond as the push watermark, once', async () => {
    const ctx = ctxWithTracker(); cleanups.push(ctx.cleanup);
    const a = triageTicket(ctx, 'a'); const b = triageTicket(ctx, 'b'); const c = triageTicket(ctx, 'c');
    const mark = at();
    ctx.db.run('UPDATE tickets SET updated_at = :t WHERE id IN (:a, :b)', { t: mark, a, b });
    ctx.db.run('UPDATE tickets SET updated_at = :t WHERE id = :c', { t: at(-1000), c });
    expect(await runSync(ctx)).toMatchObject({ pushed: 3 });
    expect(ctx.db.repos.settings.get<string>(SYNC_KEYS.lastPush)).toBe(mark);
    ctx.board.decide(a, 'approve', { actor: 'human:a' });              // a (already pushed at the mark) changes again
    ctx.board.decide(c, 'approve', { actor: 'human:a' });              // and so does c
    ctx.db.run('UPDATE tickets SET updated_at = :t WHERE id IN (:a, :c)', { t: mark, a, c });   // in the mark's millisecond
    expect(await runSync(ctx)).toMatchObject({ pushed: 2 });            // a and c, not b again
    expect(memoryTracker().items.get(c)!.state).toBe('ready_to_fix');
    expect(memoryTracker().items.get(a)!.state).toBe('ready_to_fix');
    expect(await runSync(ctx)).toMatchObject({ pushed: 0 });
  });

  it('applies a human move as a Gate 1 decision with the reason from their comment', async () => {
    const ctx = ctxWithTracker({ Rejected: 'archived' }); cleanups.push(ctx.cleanup);
    const a = triageTicket(ctx, 'a'); const b = triageTicket(ctx, 'b');
    await runSync(ctx);
    const g = memoryTracker();
    g.changes.push({ kind: 'comment', ticketId: a, body: 'Reproduced on staging, real bug', actor: 'human:alice', at: at() });
    g.changes.push({ kind: 'state', ticketId: a, externalState: 'ready_to_fix', actor: 'human:alice', at: at(1) });
    g.changes.push({ kind: 'state', ticketId: b, externalState: 'Rejected', actor: 'human:bob', at: at(2) });
    const r = await runSync(ctx);
    expect(r).toMatchObject({ applied: 2, comments: 1 });
    expect(ctx.db.repos.tickets.get(a)!.state).toBe('ready_to_fix');
    expect(ctx.db.repos.tickets.verdicts(a)[0]).toMatchObject({ verdict: 'accepted', reason: 'Reproduced on staging, real bug',
      decided_by: 'human:alice', source: 'tracker' });
    expect(ctx.db.repos.tickets.verdicts(b)[0]).toMatchObject({ verdict: 'rejected', reason: 'via tracker: Rejected', source: 'tracker' });
    expect(g.items.get(a)!.state).toBe('ready_to_fix');               // the board's new state goes back out
  });

  it('refuses moves the board does not allow, or that it cannot map, and pushes the board state back', async () => {
    const ctx = ctxWithTracker(); cleanups.push(ctx.cleanup);
    const a = triageTicket(ctx);
    await runSync(ctx);
    const g = memoryTracker();
    g.items.get(a)!.state = 'merged';                                  // someone dragged it to merged
    g.changes.push({ kind: 'state', ticketId: a, externalState: 'merged', actor: 'human:carol', at: at() });
    g.changes.push({ kind: 'state', ticketId: a, externalState: 'Icebox', actor: 'human:carol', at: at(1) });
    const r = await runSync(ctx);
    expect(r).toMatchObject({ applied: 0, refused: 2, pushed: 1 });
    expect(ctx.db.repos.tickets.get(a)!.state).toBe('triage');
    expect(g.items.get(a)!.state).toBe('triage');
    const actions = ctx.db.repos.audit.list({ subject: a }).map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['sync.refused', 'sync.unmapped']));
  });
});
