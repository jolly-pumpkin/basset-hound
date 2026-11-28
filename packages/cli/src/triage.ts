// basset triage (Gate 1): walk tickets in `triage` one at a time: approve, won't fix, reject (a
// false positive, with a reason), duplicate of another ticket, or skip. Each decision writes a verdict
// with its reason and the transition through core/board, in one transaction.
import type { CoreContext, TicketRow } from '@basset/core';

export interface TriageIo { out(s: string): void; err(s: string): void }

export interface TriageSummary { reviewed: number; approved: number; rejected: number; wont_fix: number; duplicates: number; skipped: number }

/** What a human sees for one ticket: the finding, its replays, evidence and repro script. */
export function describeTicket(ctx: CoreContext, t: TicketRow): string {
  const f = ctx.db.repos.findings.get(t.primary_finding_id);
  const route = t.route_id ? ctx.db.repos.routes.get(t.route_id)?.path_template : null;
  const lines = [`${t.id}  ${t.title}`, `  ${t.surface}${route ? ` ${route}` : ''}  severity ${t.severity ?? '-'}`];
  if (f) {
    lines.push(`  ${f.source} finding ${f.kind}: ${f.confidence_label ?? 'unlabelled'} (${f.replays_present}/${f.replays_total} replays)`);
    if (f.expected) lines.push(`  expected: ${f.expected}`);
    lines.push(`  observed: ${f.observed.slice(0, 500)}`);
    for (const id of JSON.parse(f.evidence_ids) as string[]) {
      const e = ctx.db.repos.evidence.get(id);
      lines.push(`  evidence ${id}: ${e ? `${e.kind} ${e.uri}${e.caption ? ` (${e.caption})` : ''}` : '(missing)'}`);
    }
  }
  const linked = ctx.db.repos.findings.byTicket(t.id).length;
  if (linked > 1) lines.push(`  seen ${linked} times`);
  if (t.repro_script_uri) lines.push(`  repro: ${t.repro_script_uri}`);
  const ev = ctx.db.repos.tickets.events(t.id).at(-1);
  if (ev?.reason) lines.push(`  classifier: ${ev.reason}`);
  return lines.join('\n');
}

export async function triage(ctx: CoreContext, ask: (q: string) => Promise<string>, io: TriageIo,
  opts: { actor: string }): Promise<TriageSummary> {
  const s: TriageSummary = { reviewed: 0, approved: 0, rejected: 0, wont_fix: 0, duplicates: 0, skipped: 0 };
  const tickets = ctx.db.repos.tickets.list({ state: 'triage' });
  io.err(`${tickets.length} ticket(s) in triage. For each: [a]pprove  [w]on't fix  [r]eject (false positive)  [d]uplicate  [s]kip  [q]uit.`);
  for (const t of tickets) {
    io.err(`\n${describeTicket(ctx, t)}`);
    for (;;) {
      const a = (await ask('decision? ')).toLowerCase();
      if (a === 'q') return s;
      if (a === 's' || a === '') { s.skipped++; break; }
      try {
        if (a === 'a') {
          const reason = await ask('reason (blank: approved)? ');
          ctx.board.decide(t.id, 'approve', { actor: opts.actor, reason: reason || null, source: 'cli' }); s.approved++;
        } else if (a === 'w') {
          const reason = await ask("reason (blank: won't fix)? ");
          ctx.board.decide(t.id, 'wontfix', { actor: opts.actor, reason: reason || null, source: 'cli' }); s.wont_fix++;
        } else if (a === 'r') {
          let reason = '';
          while (!reason) reason = await ask('why is it a false positive? ');
          ctx.board.decide(t.id, 'reject', { actor: opts.actor, reason, source: 'cli' }); s.rejected++;
        } else if (a === 'd') {
          const other = await ask('duplicate of which ticket id? ');
          const reason = await ask('reason (blank: duplicate of <id>)? ');
          ctx.board.decide(t.id, 'dup', { actor: opts.actor, duplicateOf: other, reason: reason || null, source: 'cli' }); s.duplicates++;
        } else { io.err('answer a, w, r, d, s or q'); continue; }
        s.reviewed++;
        break;
      } catch (e) {
        io.err(`  ${(e as Error).message}`);
      }
    }
  }
  return s;
}
