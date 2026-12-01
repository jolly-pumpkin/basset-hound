// `basset review`: the human gate between confirmed and approved. `basset stats`: precision and counts from SQL.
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

export interface Stats {
  total: number; by_status: Record<string, number>;
  /** Of the findings the verifier confirmed and a human decided: the share approved. */
  precision: number | null; human_approved: number; human_rejected: number;
  duplicate_rate: number | null;
  runs_7d: Record<string, Record<string, number>>;
}

export function stats(store: Store): Stats {
  const q = <T>(sql: string) => store.db.query<T, []>(sql).all();
  const by_status = Object.fromEntries(q<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM findings GROUP BY status').map((r) => [r.status, r.n]));
  const total = Object.values(by_status).reduce((a, b) => a + b, 0);
  const human = Object.fromEntries(q<{ to_status: string; n: number }>(
    `SELECT to_status, COUNT(DISTINCT finding_id) AS n FROM verdicts WHERE actor = 'human' AND from_status = 'confirmed' GROUP BY to_status`)
    .map((r) => [r.to_status, r.n]));
  const ha = human.approved ?? 0, hr = human.rejected ?? 0;
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const runs_7d: Stats['runs_7d'] = {};
  for (const r of q<{ role: string; status: string; n: number }>(`SELECT role, status, COUNT(*) AS n FROM runs WHERE started_at >= '${since}' GROUP BY role, status`)) {
    (runs_7d[r.role] ??= {})[r.status] = r.n;
  }
  return {
    total, by_status, precision: ha + hr ? ha / (ha + hr) : null, human_approved: ha, human_rejected: hr,
    duplicate_rate: total ? (by_status.duplicate ?? 0) / total : null, runs_7d,
  };
}

const pct = (x: number | null) => (x === null ? '-' : `${Math.round(x * 100)}%`);

export function formatStats(s: Stats): string {
  const lines = [
    `findings: ${s.total}  (${Object.entries(s.by_status).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`,
    `precision: ${pct(s.precision)}  (humans approved ${s.human_approved} and rejected ${s.human_rejected} of the confirmed findings they decided)`,
    `duplicate rate: ${pct(s.duplicate_rate)}  (findings marked duplicate; exact repeats are merged at filing and not counted)`,
    'runs, last 7 days:',
    ...Object.entries(s.runs_7d).map(([role, st]) => `  ${role}: ${Object.entries(st).map(([k, v]) => `${k} ${v}`).join(', ')}`),
  ];
  if (!Object.keys(s.runs_7d).length) lines.push('  none');
  return lines.join('\n');
}
