// Candidate duplicates for classify stage 2 (prompt templates doc, "Classifier": "top 5 by
// fingerprint distance + text similarity, order shuffled by core"). A fingerprint is a hash, so its
// "distance" is measured on the parts it hashes: surface, route template and kind. Text similarity is
// token Jaccard on title + observed. The model only ever sees these candidates, never the board.
import type { Db } from '../db/index.ts';
import type { FindingRow, TicketRow } from '../db/rows.ts';

export const CANDIDATES = 5;

export interface Candidate {
  ticket: TicketRow;
  finding: FindingRow;
  route: string | null;
  score: number;
}

const STOP = new Set(['the', 'a', 'an', 'on', 'of', 'to', 'in', 'is', 'and', 'or', 'it', 'at', 'for', 'with', 'after', 'not', 'but', 'be']);

export function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t) && !/^\d+$/.test(t)));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 0;
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n / (a.size + b.size - n);
}

/** Similarity of a finding to a ticket's primary finding: fingerprint parts, then text. */
export function similarity(f: { surface: string; route: string | null; kind: string; title: string; observed: string },
  g: { surface: string; route: string | null; kind: string; title: string; observed: string }): number {
  let s = 0;
  if (f.surface === g.surface) s += 1;
  if (f.route && f.route === g.route) s += 2;
  if (f.kind === g.kind) s += 2;
  return s + 5 * jaccard(tokens(`${f.title} ${f.observed}`), tokens(`${g.title} ${g.observed}`));
}

/**
 * The top `n` tickets for a finding, best first. Tickets already merged into another
 * (duplicate_of set) and tickets whose primary finding is this one are left out; tickets with no
 * shared fingerprint part and no shared words are never candidates.
 */
export function pickCandidates(db: Db, finding: FindingRow, n = CANDIDATES): Candidate[] {
  const routeOf = (id: string | null) => (id ? db.repos.routes.get(id)?.path_template ?? null : null);
  const me = { ...finding, route: routeOf(finding.route_id) };
  const rows = db.all<TicketRow & { f_id: string }>(
    `SELECT t.*, f.id AS f_id FROM tickets t JOIN findings f ON f.id = t.primary_finding_id
     WHERE t.duplicate_of IS NULL AND t.primary_finding_id <> :id`, { id: finding.id });
  const scored: Candidate[] = [];
  for (const r of rows) {
    const { f_id: fid, ...ticket } = r;
    const pf = db.repos.findings.get(fid)!;
    const route = routeOf(ticket.route_id ?? pf.route_id);
    const score = similarity(me, { ...pf, route });
    const sharesPart = pf.kind === finding.kind || (route !== null && route === me.route);
    if (score <= 1 && !sharesPart) continue;      // surface alone is not similarity
    scored.push({ ticket, finding: pf, route, score });
  }
  return scored.sort((a, b) => b.score - a.score || b.ticket.created_at.localeCompare(a.ticket.created_at)).slice(0, n);
}

/** Fisher-Yates with an injected random source: the core shuffles candidate order. */
export function shuffled<T>(xs: readonly T[], rand: () => number = Math.random): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}
