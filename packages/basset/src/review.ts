// `basset review`: the human gate between confirmed and approved.
import type { Store } from './db.ts';

export interface Io { out(s: string): void; ask(q: string): Promise<string> }

export async function review(store: Store, io: Io, describe: (id: number) => string): Promise<{ approved: number; rejected: number; skipped: number }> {
  const s = { approved: 0, rejected: 0, skipped: 0 };
  const todo = store.list({ status: 'confirmed' });
  io.out(`${todo.length} confirmed finding(s). For each: [a]pprove for the fixer  [r]eject  [s]kip  [q]uit`);
  for (const f of todo) {
    io.out(`\n${describe(f.id)}`);
    for (;;) {
      const a = (await io.ask('decision? ')).trim().toLowerCase();
      if (a === 'q') return s;
      if (a === 's' || a === '') { s.skipped++; break; }
      if (a === 'a') {
        store.setStatus(f.id, 'approved', { actor: 'human', reason: (await io.ask('note for the fixer (optional)? ')).trim() || null });
        s.approved++; break;
      }
      if (a === 'r') {
        let reason = '';
        while (!reason) reason = (await io.ask('why is it not a bug, or not worth fixing? ')).trim();
        store.setStatus(f.id, 'rejected', { actor: 'human', reason });
        s.rejected++; break;
      }
      io.out('answer a, r, s or q');
    }
  }
  return s;
}
