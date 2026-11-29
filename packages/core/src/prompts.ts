// core/prompts: render a role template with slots and record its hash in prompt_versions
// (technical design, "Modules and core interfaces"). Product-context slots are filled from the
// files named in basset.yaml; verdict-example slots from the most recent human verdicts.
import { existsSync, readFileSync } from 'node:fs';
import { isPromptRole, isPromptTemplate, render, type PromptRole, type PromptTemplate, type RenderedPrompt } from '@basset/prompts';
import type { BassetConfig } from './config/schema.ts';
import type { Db } from './db/index.ts';
import { UserError } from './errors.ts';
import { PLACEHOLDERS } from './scout/placeholders.ts';

function readContext(path: string | null): string {
  if (!path) return '';
  if (!existsSync(path)) throw new UserError(`product_context file not found: ${path}`);
  return readFileSync(path, 'utf8').trim();
}

/** How many recent human verdicts of each kind fill the verdicts.* slots. */
export const VERDICT_EXAMPLES = 5;

/**
 * The most recent human verdicts of one kind, as data lines for {{verdicts.rejected_examples}} and
 * {{verdicts.duplicate_examples}}. Empty until verdicts exist.
 */
export function verdictExamples(db: Db, verdict: 'rejected' | 'duplicate', limit = VERDICT_EXAMPLES): string {
  const rows = db.all<{ id: string; ticket_id: string; reason: string; title: string; kind: string; route: string | null; dup: string | null }>(
    `SELECT v.id, v.ticket_id, v.reason, t.title, f.kind, r.path_template AS route, t.duplicate_of AS dup
     FROM verdicts v JOIN tickets t ON t.id = v.ticket_id JOIN findings f ON f.id = t.primary_finding_id
     LEFT JOIN routes r ON r.id = t.route_id
     WHERE v.verdict = :verdict ORDER BY v.created_at DESC, v.id DESC LIMIT :limit`, { verdict, limit });
  const esc = (x: string) => x.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);
  return rows.map((v) => `<verdict id="${v.id}" verdict="${verdict}" ticket="${v.ticket_id}" kind="${esc(v.kind)}" route="${esc(v.route ?? '')}"${
    v.dup ? ` duplicate_of="${v.dup}"` : ''}>${esc(v.title)}: ${esc(v.reason)}</verdict>`).join('\n');
}

/** Slots every role may use that come from the deployment, not the job. */
export function deploymentSlots(config: BassetConfig, db?: Db): Record<string, string> {
  const pc = config.product_context;
  return {
    'product.what_good_looks_like': readContext(pc.what_good_looks_like),
    'product.known_quirks': readContext(pc.known_quirks),
    'product.needs_design_call': readContext(pc.needs_design_call),
    'verdicts.rejected_examples': db ? verdictExamples(db, 'rejected') : '',
    'verdicts.duplicate_examples': db ? verdictExamples(db, 'duplicate') : '',
    'perf.slow_ms': String(config.crawl.slow_ms),
  };
}

export function assertPromptRole(role: string): PromptRole {
  if (!isPromptRole(role)) throw new UserError(`No prompt for role '${role}'`);
  return role;
}

export function assertPromptTemplate(t: string): PromptTemplate {
  if (!isPromptTemplate(t)) throw new UserError(`No prompt template '${t}'`);
  return t;
}

/**
 * Renders a role prompt (or a sub-template such as classify.confirm) and, when a db is given,
 * records its version. `input` is a pre-built <inputs> block (see @basset/prompts render).
 */
export function renderPrompt(config: BassetConfig, role: string, jobSlots: Record<string, string>,
  opts: { mode?: string; db?: Db; input?: string } = {}): RenderedPrompt {
  // {{notes.environment}}: runRole fills the role's own verified notes (scout/notes.ts notesFor).
  // The scout prompt lists its placeholders ({{account.password}}, ...) for the agent to type: they
  // render as themselves, and the MCP browser tool substitutes them.
  const placeholders = Object.fromEntries(PLACEHOLDERS.map((p) => [p, `{{${p}}}`]));
  const r = render(assertPromptTemplate(role), { 'notes.environment': 'none', ...placeholders, ...deploymentSlots(config, opts.db), ...jobSlots },
    { mode: opts.mode, input: opts.input });
  opts.db?.repos.promptVersions.upsert({ hash: r.hash, role: r.role, templatePath: r.templatePath });
  return r;
}
