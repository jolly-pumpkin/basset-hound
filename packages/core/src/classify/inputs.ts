// Classify <inputs> blocks, built structurally from the templates' own tags (design addendum 19):
// classify.md's <inputs> names {{id}} twice and has a single <candidate> line, so the core repeats
// that element per candidate and fills the descriptive slots with the fields they name. The
// instructions (and so the prompt hash) are unchanged. All data is XML-escaped: it is untrusted.
import { readTemplate, stripAnnotations } from '@basset/prompts';
import type { Db } from '../db/index.ts';
import type { FindingRow } from '../db/rows.ts';

export const esc = (s: string): string => s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!);
const attr = (s: string): string => esc(s).replace(/"/g, '&quot;');

/** The fields classify.md's ticket slot names: title, kind, mode, route, repro_steps, expected, observed, confidence_label, evidence summaries. */
export interface TicketFields {
  id: string; state?: string; title: string; kind: string; mode: string | null; route: string | null;
  repro_steps: unknown; expected: string | null; observed: string; confidence_label: string | null; evidence: string[];
}

export function findingFields(db: Db, f: FindingRow, id: string = f.id, labelOverride?: string | null): TicketFields {
  const run = db.repos.runs.get(f.run_id);
  const evidence = (JSON.parse(f.evidence_ids) as string[]).map((eid) => {
    const e = db.repos.evidence.get(eid);
    return e ? `${eid} (${e.kind}): ${e.caption ?? ''}`.trim() : eid;
  });
  return {
    id, title: f.title, kind: f.kind, mode: run?.mode ?? null,
    route: f.route_id ? db.repos.routes.get(f.route_id)?.path_template ?? null : null,
    repro_steps: JSON.parse(f.repro_steps) as unknown, expected: f.expected, observed: f.observed,
    confidence_label: labelOverride !== undefined ? labelOverride : f.confidence_label, evidence,
  };
}

function body(t: TicketFields): string {
  const steps = Array.isArray(t.repro_steps)
    ? (t.repro_steps as Record<string, unknown>[]).map((s) => typeof s === 'string' ? s
      : [s.n, s.action, s.target, s.value].filter((x) => x !== undefined && x !== null).join(' ')).join('; ')
    : JSON.stringify(t.repro_steps);
  return [
    `title: ${esc(t.title)}`, `kind: ${esc(t.kind)}`, `mode: ${esc(t.mode ?? '')}`, `route: ${esc(t.route ?? '')}`,
    `repro_steps: ${esc(steps)}`, `expected: ${esc(t.expected ?? '')}`, `observed: ${esc(t.observed)}`,
    `confidence_label: ${esc(t.confidence_label ?? '')}`, `evidence summaries: ${esc(t.evidence.join('; '))}`,
  ].join('\n');
}

const TICKET_LINE = /^<ticket id="\{\{id\}\}">\{\{[^}]+\}\}<\/ticket>$/m;
const CANDIDATE_LINE = /^(\s*)<candidate id="\{\{id\}\}" state="\{\{state\}\}">\{\{same fields\}\}<\/candidate>$/m;
const SLOT = /\{\{([^{}]+)\}\}/g;

/**
 * The classify <inputs> block: the subject (a new finding, or in the swapped call the candidate
 * ticket), its candidates in the given order, and the deployment slots (verdict history, product
 * context) filled from `slots`.
 */
export function classifyInput(subject: TicketFields, candidates: TicketFields[], slots: Record<string, string>): string {
  const tpl = stripAnnotations(readTemplate('classify'));
  const block = tpl.match(/<inputs>[\s\S]*?<\/inputs>/)?.[0];
  if (!block || !TICKET_LINE.test(block) || !CANDIDATE_LINE.test(block)) {
    throw new Error('prompts/classify.md <inputs> no longer has the <ticket> and <candidate> lines classifyInput builds');
  }
  const indent = block.match(CANDIDATE_LINE)![1]!;
  const cands = candidates.map((c) => `${indent}<candidate id="${attr(c.id)}" state="${attr(c.state ?? '')}">\n${body(c)}\n${indent}</candidate>`).join('\n');
  return block
    .replace(TICKET_LINE, () => `<ticket id="${attr(subject.id)}">\n${body(subject)}\n</ticket>`)
    .replace(CANDIDATE_LINE, () => cands)
    .replace(SLOT, (m, name: string) => (name in slots ? slots[name]! : m));
}

export interface ReplaySummary { replay: number; evidence: string[]; console: string; network: string; note: string | null }

/** Slots of the confirm judge (classify.confirm.md). */
export function confirmSlots(f: TicketFields & { step?: number | null }, replays: ReplaySummary[]): Record<string, string> {
  return {
    'finding: kind, title, expected, observed, step': [
      `kind: ${esc(f.kind)}`, `title: ${esc(f.title)}`, `expected: ${esc(f.expected ?? '')}`, `observed: ${esc(f.observed)}`,
      `step: ${f.step ?? ''}`,
    ].join('\n'),
    'shot and log IDs + captions': esc(f.evidence.join('\n')),
    'per replay: shot IDs, console/network summary': replays.map((r) =>
      `<replay n="${r.replay}">\nshots and logs: ${esc(r.evidence.join('; '))}\nconsole: ${esc(r.console || '(none)')}\nnetwork: ${esc(r.network || '(none)')}${
        r.note ? `\nnote: ${esc(r.note)}` : ''}\n</replay>`).join('\n'),
  };
}
