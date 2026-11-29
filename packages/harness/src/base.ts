// Shared adapter behavior (technical design, "Harness adapters and conformance", items 1-7):
//  1. systemPrompt -> AGENTS.md, copied to CLAUDE.md and GEMINI.md in workdir; only `input` is the prompt.
//  2. MCP config in the harness's format, pointing at Basset's MCP server with a role token.
//  3. Result schema through the harness's schema flag where one exists; always validated anyway.
//  4. structured_output or the last JSON object, validated with Zod; one repair (resume or re-run)
//     with the design's message; a second failure is exit 'invalid_output'.
//  5. timeoutMs through the AbortSignal: SIGTERM, then SIGKILL after 10 s; maxSpendUsd from
//     streamed usage where the harness reports it, otherwise by timeout only.
//  6. The full transcript is written to a file (stored as evidence by the core; usage goes on runs).
//  7. Schemas stay flat (enforced in @basset/prompts).
import { createWriteStream, mkdirSync, writeFileSync, type WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  HarnessAdapter, HarnessCapabilities, HarnessResult, JobSpec, ResultEnvelope,
} from '@basset/plugin-api';
import { isPromptRole, schemaFor, schemaForJson } from '@basset/prompts';
import type { z } from 'zod';
import { extractLastJsonObject } from './json.ts';
import { LocalRunner, type ProcessRunner, type ProcessSpec, type RunningProcess } from './process.ts';

export const KILL_AFTER_MS = 10_000;
export const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'] as const;

export function repairMessage(error: string): string {
  return `Your last message did not match the schema: ${error}. Reply with only the corrected JSON.`;
}

/** The Zod schema a run's output is validated with. `resultSchema` (the JobSpec's) names a
 * sub-template in its title (e.g. classify.confirm); otherwise the role's schema applies. */
export type SchemaResolver = (role: string, resultSchema?: Record<string, unknown>) => z.ZodType | undefined;
export const defaultSchemas: SchemaResolver = (role, resultSchema) =>
  schemaForJson(resultSchema) ?? (isPromptRole(role) ? schemaFor(role) : undefined);

export interface BaseAdapterOptions {
  runner?: ProcessRunner;
  schemas?: SchemaResolver;
  /** Path or name of the harness binary. */
  bin?: string;
  /** Where transcripts are written (default: <tmp>/basset-transcripts). */
  transcriptDir?: string;
  /** SIGTERM-to-SIGKILL grace (default 10 s, per the design). */
  killAfterMs?: number;
}

/** What one harness process produced, as parsed by the adapter. */
export interface ParsedRun {
  /** The model's final message as text. */
  finalMessage: string;
  /** Schema-enforced output when the harness has one (Claude Code's structured_output). */
  structured?: unknown;
  /** Session/thread id, for resuming on repair. */
  sessionId?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  /** Tool calls the harness refused (logged for H4). */
  deniedTools?: string[];
}

export interface Attempt {
  /** 1 = first run, 2 = repair. */
  n: 1 | 2;
  /** On repair: the error and the previous session id (if the harness can resume). */
  repair?: { message: string; sessionId?: string };
}

export interface PreparedFiles {
  dir: string;
  schemaPath: string;
  mcpConfigPath: string | null;
  extraEnv: Record<string, string>;
  /** Per-run scratch values an adapter sets in invocation() and reads in parse(). */
  scratch: Record<string, string>;
}

/** Live view of streamed output, so the base can enforce the spend cap mid-run. */
export interface StreamState { costUsd?: number }

export abstract class BaseAdapter implements HarnessAdapter {
  abstract readonly name: string;
  protected readonly runner: ProcessRunner;
  protected readonly schemas: SchemaResolver;
  protected readonly bin: string;
  protected readonly transcriptDir: string;
  protected readonly killAfterMs: number;

  constructor(defaultBin: string, opts: BaseAdapterOptions = {}) {
    this.runner = opts.runner ?? new LocalRunner();
    this.schemas = opts.schemas ?? defaultSchemas;
    this.bin = opts.bin ?? defaultBin;
    this.transcriptDir = opts.transcriptDir ?? join(tmpdir(), 'basset-transcripts');
    this.killAfterMs = opts.killAfterMs ?? KILL_AFTER_MS;
  }

  abstract capabilities(): Promise<HarnessCapabilities>;
  abstract health(): Promise<{ ok: boolean; version?: string; detail?: string }>;

  /** Writes the harness-specific MCP config (and anything else it needs) under `dir`. */
  protected abstract prepare(spec: JobSpec, dir: string): PreparedFiles;
  /** Builds one CLI invocation. */
  protected abstract invocation(spec: JobSpec, files: PreparedFiles, attempt: Attempt): ProcessSpec;
  /** Updates live state from one stdout line (spend cap). */
  protected abstract observe(line: string, state: StreamState): void;
  /** Parses everything one process wrote. */
  protected abstract parse(stdout: string[], files: PreparedFiles): ParsedRun;

  async run(spec: JobSpec, signal: AbortSignal): Promise<HarnessResult> {
    const started = Date.now();
    const schema = this.schemas(spec.role, spec.resultSchema);
    if (!schema) throw new Error(`${this.name}: no result schema for role '${spec.role}'`);

    // 1. Instruction files: the stable part, identical across harnesses.
    mkdirSync(spec.workdir, { recursive: true });
    for (const f of INSTRUCTION_FILES) writeFileSync(join(spec.workdir, f), spec.systemPrompt);

    // 2-3. Harness config (MCP, schema file) lives beside the workdir, not inside it.
    const dir = join(spec.workdir, '.basset');
    mkdirSync(dir, { recursive: true });
    const files = this.prepare(spec, dir);

    mkdirSync(this.transcriptDir, { recursive: true });
    const transcriptPath = join(this.transcriptDir, `${spec.runId}.${this.name}.jsonl`);
    const transcript = createWriteStream(transcriptPath, { flags: 'a' });
    const usage: HarnessResult['usage'] = { wallMs: 0 };
    const add = (p: ParsedRun) => {
      if (p.inputTokens !== undefined) usage.inputTokens = (usage.inputTokens ?? 0) + p.inputTokens;
      if (p.outputTokens !== undefined) usage.outputTokens = (usage.outputTokens ?? 0) + p.outputTokens;
      if (p.costUsd !== undefined) usage.costUsd = (usage.costUsd ?? 0) + p.costUsd;
    };
    const done = async (r: Omit<HarnessResult, 'usage' | 'transcriptPath'>): Promise<HarnessResult> => {
      usage.wallMs = Date.now() - started;
      writeEvent(transcript, { basset: 'end', exit: r.exit, usage });
      await new Promise<void>((resolve) => transcript.end(resolve));
      return { ...r, transcriptPath, usage };
    };

    let attempt: Attempt = { n: 1 };
    for (;;) {
      writeEvent(transcript, { basset: 'attempt', n: attempt.n, repair: attempt.repair?.message ?? null });
      const proc = await this.#runOnce(spec, files, attempt, signal, transcript, usage.costUsd ?? 0);
      add(proc.parsed);
      if (proc.parsed.deniedTools?.length) {
        writeEvent(transcript, { basset: 'denied_tools', tools: proc.parsed.deniedTools });
      }
      if (proc.aborted) return done({ envelope: null, rawFinalMessage: proc.parsed.finalMessage, exit: 'timeout' });
      if (proc.overSpend) {
        writeEvent(transcript, { basset: 'spend_cap', maxSpendUsd: spec.maxSpendUsd });
        return done({ envelope: null, rawFinalMessage: proc.parsed.finalMessage, exit: 'crashed' });
      }

      const candidate = proc.parsed.structured ?? extractLastJsonObject(proc.parsed.finalMessage);
      if (candidate === null || candidate === undefined) {
        if (proc.exit.code !== 0 && !proc.parsed.finalMessage) {
          return done({ envelope: null, rawFinalMessage: proc.stderrTail, exit: 'crashed' });
        }
      }
      const error = validate(schema, candidate, spec);
      if (!error) {
        return done({ envelope: candidate as ResultEnvelope<unknown>, rawFinalMessage: proc.parsed.finalMessage, exit: 'ok' });
      }
      writeEvent(transcript, { basset: 'invalid_output', attempt: attempt.n, error });
      if (attempt.n === 2) {
        return done({ envelope: null, rawFinalMessage: proc.parsed.finalMessage, exit: 'invalid_output' });
      }
      attempt = { n: 2, repair: { message: repairMessage(error), sessionId: proc.parsed.sessionId } };
    }
  }

  async #runOnce(spec: JobSpec, files: PreparedFiles, attempt: Attempt, signal: AbortSignal,
    transcript: WriteStream, spentSoFar: number) {
    const inv = this.invocation(spec, files, attempt);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const state: StreamState = {};
    let overSpend = false;
    let aborted = signal.aborted;
    let proc: RunningProcess | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const terminate = () => {
      if (!proc) return;
      proc.kill('SIGTERM');
      killTimer = setTimeout(() => proc?.kill('SIGKILL'), this.killAfterMs);
    };
    const onAbort = () => { aborted = true; terminate(); };

    proc = this.runner.spawn({ ...inv, role: spec.role, ...(spec.sandboxImage ? { image: spec.sandboxImage } : {}) }, (stream, line) => {
      writeEvent(transcript, { stream, line });
      if (stream === 'stderr') { stderr.push(line); if (stderr.length > 50) stderr.shift(); return; }
      stdout.push(line);
      this.observe(line, state);
      if (!overSpend && spec.maxSpendUsd > 0 && state.costUsd !== undefined
        && spentSoFar + state.costUsd > spec.maxSpendUsd) {
        overSpend = true;
        terminate();
      }
    });
    if (aborted) terminate();
    else signal.addEventListener('abort', onAbort, { once: true });
    const exit = await proc.exited;
    signal.removeEventListener('abort', onAbort);
    if (killTimer) clearTimeout(killTimer);
    writeEvent(transcript, { basset: 'exit', code: exit.code, signal: exit.signal, pid: proc.pid });
    let parsed: ParsedRun;
    try { parsed = this.parse(stdout, files); } catch { parsed = { finalMessage: '' }; }
    return { exit, parsed, aborted, overSpend, pid: proc.pid, stderrTail: stderr.join('\n') };
  }
}

function writeEvent(w: WriteStream, e: Record<string, unknown>) {
  w.write(JSON.stringify({ at: new Date().toISOString(), ...e }) + '\n');
}

/** Returns null when valid, else a one-line error for the repair prompt. */
export function validate(schema: z.ZodType, candidate: unknown, spec: Pick<JobSpec, 'jobId'>): string | null {
  if (candidate === null || candidate === undefined) return 'no JSON object found in the final message';
  const r = schema.safeParse(candidate);
  if (!r.success) {
    return r.error.issues.slice(0, 8).map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`).join('; ');
  }
  const env = candidate as { job_id?: unknown; outcome?: unknown; refusal?: unknown };
  if (env.job_id !== spec.jobId) return `job_id: expected "${spec.jobId}"`;
  if (env.outcome === 'refused' && !env.refusal) return 'refusal: required when outcome is "refused"';
  if (env.outcome !== 'refused' && env.refusal) return 'refusal: must be null unless outcome is "refused"';
  return null;
}
