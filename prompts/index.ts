// @basset/prompts: role templates (<role>.md, copied verbatim from the prompt templates doc),
// their Zod result schemas (<role>.schema.ts), and a pure slot renderer. The core wraps this in
// core/prompts.ts, which fills product context and records prompt_versions.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import * as classify from './classify.schema.ts';
import * as classifyConfirm from './classify.confirm.schema.ts';
import * as crawlNotify from './crawl_notify.schema.ts';
import * as crawlUi from './crawl_ui.schema.ts';
import * as explore from './explore.schema.ts';
import * as fix from './fix.schema.ts';
import * as reviewPr from './review_pr.schema.ts';
import * as revise from './revise.schema.ts';
import * as scout from './scout.schema.ts';
import * as scoutAccount from './scout.account.schema.ts';
import * as scoutRepo from './scout.repo.schema.ts';
import * as scoutTools from './scout.tools.schema.ts';

export { envelope, SEVERITY } from './envelope.schema.ts';
export type { CrawlUiFinding, CrawlUiResult } from './crawl_ui.schema.ts';
export type { ClassifyResult } from './classify.schema.ts';
export type { ClassifyConfirmResult } from './classify.confirm.schema.ts';
export type { CrawlNotifyResult } from './crawl_notify.schema.ts';
export type { ExploreResult } from './explore.schema.ts';
export type { FixResult } from './fix.schema.ts';
export type { ReviewPrResult } from './review_pr.schema.ts';
export type { ScoutResult } from './scout.schema.ts';
export type { ScoutAccountResult } from './scout.account.schema.ts';
export { CAPTURE_FIELDS as SCOUT_CAPTURE_FIELDS } from './scout.account.schema.ts';
export type { ScoutRepoResult } from './scout.repo.schema.ts';
export type { ScoutToolsResult } from './scout.tools.schema.ts';
export { RECIPE_ACTIONS as SCOUT_RECIPE_ACTIONS } from './scout.schema.ts';
export { FINDING_KINDS as CRAWL_UI_FINDING_KINDS, MODES as CRAWL_UI_MODES } from './crawl_ui.schema.ts';

export const PROMPT_ROLES = ['scout', 'explore', 'crawl_ui', 'crawl_notify', 'classify', 'fix', 'revise', 'review_pr'] as const;
export type PromptRole = (typeof PROMPT_ROLES)[number];

/**
 * Sub-templates: extra prompts a role runs besides its main one. `classify.confirm` is the
 * finding judge, run as a classify-role call (design addendum 8).
 */
export const SUB_TEMPLATES = { 'classify.confirm': 'classify', 'scout.repo': 'scout', 'scout.tools': 'scout', 'scout.account': 'scout' } as const satisfies Record<string, PromptRole>;
export type SubTemplate = keyof typeof SUB_TEMPLATES;
export type PromptTemplate = PromptRole | SubTemplate;
export const PROMPT_TEMPLATES: readonly PromptTemplate[] = [...PROMPT_ROLES, ...(Object.keys(SUB_TEMPLATES) as SubTemplate[])];

const MODULES = {
  explore, crawl_ui: crawlUi, crawl_notify: crawlNotify, classify, fix, revise, review_pr: reviewPr,
  'classify.confirm': classifyConfirm, scout, 'scout.repo': scoutRepo, 'scout.tools': scoutTools,
  'scout.account': scoutAccount,
} as const;

export function isPromptTemplate(t: string): t is PromptTemplate {
  return (PROMPT_TEMPLATES as readonly string[]).includes(t);
}

/** The role a template runs as (a role's own template runs as that role). */
export function roleOfTemplate(t: PromptTemplate): PromptRole {
  return (SUB_TEMPLATES as Record<string, PromptRole>)[t] ?? (t as PromptRole);
}

export const PROMPTS_DIR: string = import.meta.dirname;

export function isPromptRole(role: string): role is PromptRole {
  return (PROMPT_ROLES as readonly string[]).includes(role);
}

/** Zod schema of the full envelope for a role (or sub-template). */
export function schemaFor(role: PromptTemplate): z.ZodType {
  return MODULES[role].schema;
}

/** Zod schema of the role's `result` payload alone. */
export function resultSchemaFor(role: PromptTemplate): z.ZodType {
  return MODULES[role].result;
}

export function refusalCodesFor(role: PromptTemplate): readonly string[] | null {
  return MODULES[role].REFUSAL_CODES;
}

/** JSON Schema of the envelope, for harness schema flags. */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { target: 'draft-7', io: 'output' }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}

/**
 * JSON Schema of a template's envelope. Its `title` names the template, so an adapter can
 * validate a sub-template's output with the right Zod schema (schemaForJson).
 */
export function jsonSchemaFor(role: PromptTemplate): Record<string, unknown> {
  return { title: role, ...toJsonSchema(schemaFor(role)) };
}

/** The Zod schema a JobSpec's resultSchema stands for, by its title; undefined if none. */
export function schemaForJson(js: Record<string, unknown> | undefined): z.ZodType | undefined {
  const t = js?.title;
  return typeof t === 'string' && isPromptTemplate(t) ? schemaFor(t) : undefined;
}

export function templatePath(role: PromptTemplate): string {
  return join(PROMPTS_DIR, `${role}.md`);
}

export function readTemplate(role: PromptTemplate): string {
  return readFileSync(templatePath(role), 'utf8');
}

/** The crawl_ui mode blocks (crawl_ui.modes.md), copied from the doc's "Mode blocks" table. */
export function readModeBlocks(): Record<string, string> {
  const text = readFileSync(join(PROMPTS_DIR, 'crawl_ui.modes.md'), 'utf8');
  const out: Record<string, string> = {};
  for (const part of text.split(/^## /m).slice(1)) {
    const nl = part.indexOf('\n');
    out[part.slice(0, nl).trim()] = part.slice(nl + 1).trim();
  }
  return out;
}

const SLOT = /\{\{([^{}]+)\}\}/g;

/** Every distinct slot name ({{...}}) in a text. */
export function slotsIn(text: string): string[] {
  return [...new Set([...text.matchAll(SLOT)].map((m) => m[1]!))];
}

export class MissingSlotError extends Error {
  readonly role: string;
  readonly missing: string[];
  constructor(role: string, missing: string[]) {
    super(`prompt ${role}: unfilled slots: ${missing.join(', ')}`);
    this.role = role;
    this.missing = missing;
  }
}

/**
 * Drops the doc's slot annotations: a trailing `<2+ spaces># ...` on a line that holds a slot or
 * a tag (design addendum 6). Lines of prose that merely contain '#' are untouched.
 */
export function stripAnnotations(text: string): string {
  return text.split('\n').map((line) =>
    /\{\{|<[a-z_/]/.test(line) ? line.replace(/\s{2,}#\s.*$/, '') : line).join('\n');
}

function fill(role: string, text: string, slots: Record<string, string>): string {
  const missing = slotsIn(text).filter((s) => !(s in slots));
  if (missing.length) throw new MissingSlotError(role, missing);
  // Values are inserted once; slot-like text inside values is never expanded.
  return text.replace(SLOT, (_m, name: string) => slots[name]!);
}

export interface RenderedPrompt {
  /** The role the template runs as. */
  role: PromptRole;
  template: PromptTemplate;
  /** Blocks other than <inputs>: written to AGENTS.md / CLAUDE.md / GEMINI.md. */
  systemPrompt: string;
  /** The job-specific <inputs> block, passed as the prompt. */
  input: string;
  /** sha256 of the rendered template without job inputs (prompt_versions.hash). */
  hash: string;
  templatePath: string;
}

const INPUTS = /<inputs>[\s\S]*?<\/inputs>\n?/;

/**
 * Renders a role template. `slots` must fill every slot in the template; the crawl_ui
 * `mode_block` slot may instead be given as `mode` (a mode name), which is expanded from
 * crawl_ui.modes.md and filled in turn.
 */
export function render(template: PromptTemplate, slots: Record<string, string>,
  opts: { mode?: string; input?: string } = {}): RenderedPrompt {
  const role = roleOfTemplate(template);
  const text = stripAnnotations(readTemplate(template));
  const all = { ...slots };
  let modesText = '';
  if (template === 'crawl_ui' && opts.mode !== undefined) {
    const modes = readModeBlocks();
    const block = modes[opts.mode];
    if (block === undefined) throw new Error(`unknown crawl_ui mode '${opts.mode}'`);
    all.mode_block = fill(role, block, slots);
    modesText = readFileSync(join(PROMPTS_DIR, 'crawl_ui.modes.md'), 'utf8');
  }
  const m = text.match(INPUTS);
  if (!m) throw new Error(`prompt ${template} has no <inputs> block`);
  const systemTemplate = text.replace(INPUTS, '').replace(/\n{3,}/g, '\n\n');
  const systemPrompt = fill(template, systemTemplate, all);
  // A pre-built <inputs> block replaces the template's: the core builds it structurally where the
  // template's inputs repeat an element (one <candidate> per candidate) or name a slot twice.
  const input = (opts.input ?? fill(template, m[0], all)).trimEnd() + '\n';
  // The mode table is part of the crawl_ui template, so it is part of its version.
  const hash = createHash('sha256').update(systemPrompt).update(modesText).digest('hex');
  return { role, template, systemPrompt, input, hash, templatePath: `prompts/${template}.md` };
}
