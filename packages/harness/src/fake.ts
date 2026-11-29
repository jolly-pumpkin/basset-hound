// FakeHarness: replays scripted envelopes so the core can be tested without model calls.
import type {
  HarnessAdapter, HarnessCapabilities, HarnessResult, JobSpec, ResultEnvelope,
} from '@basset/plugin-api';

export interface FakeStep {
  envelope?: ResultEnvelope<unknown> | null;
  exit?: HarnessResult['exit'];
  /** Simulated wall time; honours the abort signal (ends with exit 'timeout'). */
  delayMs?: number;
  costUsd?: number;
  /** Throw instead of returning (simulates an adapter crash). */
  throws?: string;
  /** Simulates a coding agent's work in the run's workdir (edit files, git commit) before it answers. */
  edits?: (workdir: string, spec: JobSpec) => void | Promise<void>;
}

/** A minimal valid envelope for a job: outcome 'done', no result. */
export function doneEnvelope(spec: Pick<JobSpec, 'role' | 'jobId'>, result: unknown = null): ResultEnvelope<unknown> {
  return { schema_version: '1', role: spec.role, job_id: spec.jobId, outcome: 'done', refusal: null, result,
    notes_for_humans: null };
}

export type FakeScript = FakeStep[] | ((spec: JobSpec) => FakeStep);

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true); }, ms);
    const onAbort = () => { clearTimeout(t); resolve(false); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class FakeHarness implements HarnessAdapter {
  readonly name = 'fake';
  readonly calls: JobSpec[] = [];
  readonly #script: FakeScript;

  constructor(script: FakeScript = []) { this.#script = script; }

  async capabilities(): Promise<HarnessCapabilities> {
    return { headless: true, mcp: true, schemaFlag: 'enforced', reportsCost: true, resume: false, attach: false };
  }

  async health() { return { ok: true, version: 'fake' }; }

  async run(spec: JobSpec, signal: AbortSignal): Promise<HarnessResult> {
    this.calls.push(spec);
    const step: FakeStep = typeof this.#script === 'function'
      ? this.#script(spec)
      : this.#script.shift() ?? { envelope: doneEnvelope(spec) };
    const started = Date.now();
    if (step.delayMs && !(await sleep(step.delayMs, signal))) {
      return { envelope: null, rawFinalMessage: '', transcriptPath: '', exit: 'timeout',
        usage: { wallMs: Date.now() - started } };
    }
    if (step.throws) throw new Error(step.throws);
    if (step.edits) await step.edits(spec.workdir, spec);
    const envelope = step.envelope === undefined ? null : step.envelope;
    return {
      envelope,
      rawFinalMessage: JSON.stringify(envelope),
      transcriptPath: '',
      exit: step.exit ?? (envelope ? 'ok' : 'invalid_output'),
      usage: { wallMs: Date.now() - started, costUsd: step.costUsd ?? 0, inputTokens: 0, outputTokens: 0 },
    };
  }
}
