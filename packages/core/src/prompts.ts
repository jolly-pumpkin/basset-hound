// core/prompts: render a role template with slots and record its hash in prompt_versions
// (technical design, "Modules and core interfaces"). Product-context slots are filled from the
// files named in basset.yaml; verdict-example slots stay empty until the verdicts exist (M4).
import { existsSync, readFileSync } from 'node:fs';
import { isPromptRole, render, type PromptRole, type RenderedPrompt } from '@basset/prompts';
import type { BassetConfig } from './config/schema.ts';
import type { Db } from './db/index.ts';
import { UserError } from './errors.ts';

function readContext(path: string | null): string {
  if (!path) return '';
  if (!existsSync(path)) throw new UserError(`product_context file not found: ${path}`);
  return readFileSync(path, 'utf8').trim();
}

/** Slots every role may use that come from the deployment, not the job. */
export function deploymentSlots(config: BassetConfig): Record<string, string> {
  const pc = config.product_context;
  return {
    'product.what_good_looks_like': readContext(pc.what_good_looks_like),
    'product.known_quirks': readContext(pc.known_quirks),
    'product.needs_design_call': readContext(pc.needs_design_call),
    'verdicts.rejected_examples': '',
    'verdicts.duplicate_examples': '',
    'perf.slow_ms': String(config.crawl.slow_ms),
  };
}

export function assertPromptRole(role: string): PromptRole {
  if (!isPromptRole(role)) throw new UserError(`No prompt for role '${role}'`);
  return role;
}

/** Renders a role prompt and, when a db is given, records its version. */
export function renderPrompt(config: BassetConfig, role: string, jobSlots: Record<string, string>,
  opts: { mode?: string; db?: Db } = {}): RenderedPrompt {
  const r = render(assertPromptRole(role), { ...deploymentSlots(config), ...jobSlots }, { mode: opts.mode });
  opts.db?.repos.promptVersions.upsert({ hash: r.hash, role: r.role, templatePath: r.templatePath });
  return r;
}
