// Runs one role on its configured harness: renders the prompt, records the run (prompt hash,
// harness, model, usage, transcript as evidence), attaches the run's MCP backends with a role
// token, and returns the validated envelope. Job handlers decide what to do with the result.
import { pauseCreation } from './accounts/provision.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HarnessResult, JobSpec, Outcome, ResultEnvelope, Role } from '@basset/plugin-api';
import { toolsForRole } from '@basset/plugin-api';
import { jsonSchemaFor, type PromptTemplate } from '@basset/prompts';
import type { BassetConfig } from './config/schema.ts';
import type { JobRow } from './db/index.ts';
import type { CoreContext } from './jobs/types.ts';
import type { RunHandlers } from './mcp.ts';
import { renderPrompt } from './prompts.ts';
import { notesFor } from './scout/notes.ts';

/**
 * Environment passed to each harness inside its sandbox. Harnesses run on their CLI's own login
 * (claude auth login / codex login), which the adapters copy into the run; the only variable passed
 * through is Claude Code's CLI token from `claude setup-token`, for machines without a login file.
 */
export const HARNESS_ENV: Record<string, string[]> = {
  'claude-code': ['CLAUDE_CODE_OAUTH_TOKEN'],
  codex: [],
  opencode: [],
  gemini: [],
};

export function dataDir(config: BassetConfig): string { return dirname(config.db); }

export function resolveHarness(config: BassetConfig, role: Role): { harness: string; model: string | null } {
  const r = config.harness.roles[role];
  const harness = r?.harness ?? config.harness.default;
  const alias = r?.model ?? 'default';
  const models = config.harness.models[harness];
  // An alias that is not in the table is passed through as a model name.
  const model = models && alias in models ? models[alias] ?? null : alias === 'default' ? null : alias;
  return { harness, model };
}

export function roleEnv(harness: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of HARNESS_ENV[harness] ?? []) if (env[k]) out[k] = env[k]!;
  return out;
}

export interface RoleRunOptions {
  role: Role;
  job: JobRow;
  signal: AbortSignal;
  /** Job slots for the template. */
  slots?: Record<string, string>;
  /** A sub-template to run instead of the role's own (e.g. classify.confirm). */
  template?: PromptTemplate;
  /** A pre-built <inputs> block (see renderPrompt). */
  input?: string;
  mode?: string;
  /** Per-run MCP backends (e.g. the browser session). */
  handlers?: RunHandlers;
  /** Default: every MCP tool the role may call. */
  allowedTools?: string[];
  /** Override harness / model / timeout (review_pr's own harness, tests, conformance). */
  harness?: string;
  model?: string | null;
  timeoutMs?: number;
  /** Run in this directory (fix and revise: the target repo's checkout) instead of a fresh one. */
  workdir?: string;
  /**
   * The account role this run works as, for the {{notes.environment}} slot. Default: the role of
   * the job's `account` param, else the first account's role.
   */
  accountRole?: string | null;
  /** The sandbox image to run in instead of the role's (the repo scout runs in the fix image). */
  sandboxImage?: string;
}

/** The account role a job works as: its `account` param's role, else the first account's. */
export function accountRoleOf(config: BassetConfig, job: JobRow): string | null {
  let account: unknown;
  try { account = (JSON.parse(job.params || '{}') as Record<string, unknown>).account; } catch { account = undefined; }
  const a = config.target.accounts.find((x) => x.id === account) ?? config.target.accounts[0];
  return a?.role ?? null;
}

/** revise is a fix round: without its own entry it uses fix's timeout and spend cap. */
const FALLBACK_ROLE: Partial<Record<Role, Role>> = { revise: 'fix' };

export interface RoleRunResult {
  runId: string;
  outcome: Outcome;
  envelope: ResultEnvelope<unknown> | null;
  harness: HarnessResult;
  evidenceIds: string[];
}

export function runOutcome(r: HarnessResult): Outcome {
  if (r.exit === 'timeout') return 'timeout';
  if (r.exit !== 'ok' || !r.envelope) return 'failed';
  return r.envelope.outcome;
}

export async function runRole(ctx: CoreContext, o: RoleRunOptions): Promise<RoleRunResult> {
  const { config, db } = ctx;
  const resolved = resolveHarness(config, o.role);
  const harnessName = o.harness ?? resolved.harness;
  const adapter = ctx.harnesses.get(harnessName);
  const template = o.template ?? (o.role as PromptTemplate);
  const accountRole = o.accountRole !== undefined ? o.accountRole : accountRoleOf(config, o.job);
  const notes = notesFor(db, config, template === 'classify.confirm' ? 'classify' : o.role, accountRole);
  const prompt = renderPrompt(config, template, { 'notes.environment': notes.text, ...o.slots }, { mode: o.mode, db, input: o.input });
  const model = o.model !== undefined ? o.model : resolved.model;
  const runId = db.repos.runs.start({ jobId: o.job.id, role: o.role, harness: adapter.name, model,
    mode: o.mode ?? null, promptHash: prompt.hash });
  if (notes.factIds.length) db.repos.runs.setFactIds(runId, notes.factIds);
  const workdir = o.workdir ?? join(dataDir(config), 'work', runId);
  const fb = FALLBACK_ROLE[o.role];
  mkdirSync(workdir, { recursive: true });
  const mcp = ctx.mcp ? [await ctx.mcp.attach({ runId, jobId: o.job.id, role: o.role }, o.handlers)] : [];
  const spec: JobSpec = {
    jobId: o.job.id, runId, role: o.role, workdir,
    systemPrompt: prompt.systemPrompt, input: prompt.input,
    resultSchema: jsonSchemaFor(template),
    mcpServers: mcp,
    allowedTools: o.allowedTools ?? toolsForRole(o.role),
    model,
    timeoutMs: o.timeoutMs ?? (config.harness.timeout_s[o.role] ?? (fb && config.harness.timeout_s[fb]) ?? 600) * 1000,
    maxSpendUsd: config.limits.per_job_spend_usd[o.role] ?? (fb && config.limits.per_job_spend_usd[fb]) ?? 0,
    env: roleEnv(adapter.name),
    ...(o.sandboxImage ? { sandboxImage: o.sandboxImage } : {}),
  };
  let res: HarnessResult;
  try {
    res = await adapter.run(spec, o.signal);
  } catch (err) {
    db.repos.runs.finish(runId, { outcome: 'failed' });
    throw err;
  } finally {
    ctx.mcp?.detach(runId);
  }
  const evidenceIds = recordTranscript(ctx, runId, res.transcriptPath);
  const outcome = runOutcome(res);
  db.repos.runs.finish(runId, {
    outcome, refusal_code: res.envelope?.refusal?.code ?? null,
    input_tokens: res.usage.inputTokens ?? null, output_tokens: res.usage.outputTokens ?? null,
    cost_usd: res.usage.costUsd ?? null, wall_ms: res.usage.wallMs,
    transcript_uri: res.transcriptPath ? pathToFileURL(res.transcriptPath).href : null,
    result_json: res.envelope ? JSON.stringify(res.envelope.result) : null,
  });
  // A REAL_DATA refusal from any run stops account creation until a person clears it (design addendum 49).
  if (res.envelope?.refusal?.code === 'REAL_DATA' && config.target.account_creation.enabled) {
    pauseCreation(ctx, `a ${o.role} run (${runId}) refused REAL_DATA`, `job:${o.job.id}`);
  }
  return { runId, outcome, envelope: res.envelope, harness: res, evidenceIds };
}

/** The full transcript is stored as evidence (kind `transcript`). */
export function recordTranscript(ctx: CoreContext, runId: string, path: string): string[] {
  if (!path || !existsSync(path)) return [];
  const data = readFileSync(path);
  return [ctx.db.repos.evidence.insert({
    runId, kind: 'transcript', uri: pathToFileURL(path).href, mime: 'application/x-ndjson',
    caption: 'harness transcript', sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length,
  })];
}
