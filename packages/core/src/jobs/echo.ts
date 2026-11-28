// echo: a minimal job that runs one harness call and records a run (conformance case H1's shape).
// Used to exercise the queue, workers and CLI end to end with FakeHarness.
// Params: outcome (done|nothing_found|refused|failed), message, delay_ms, harness, timeout_ms, crash.
import type { JobSpec, Role } from '@basset/plugin-api';
import type { JobHandler } from './types.ts';
import { JobFailure } from './types.ts';

export const echoHandler: JobHandler = {
  kind: 'echo',
  implemented: true,
  timeoutMs: (_ctx, job) => {
    const p = JSON.parse(job.params) as { timeout_ms?: number | string };
    return p.timeout_ms ? Number(p.timeout_ms) : 60_000;
  },
  async handle(job, ctx) {
    const p = ctx.params as { outcome?: string; message?: string; delay_ms?: number | string; harness?: string;
      crash?: string | boolean };
    const outcome = (p.outcome ?? 'done') as 'done' | 'nothing_found' | 'refused' | 'failed';
    const harnessName = p.harness ?? 'fake';
    const adapter = ctx.harnesses.get(harnessName);
    const runId = ctx.db.repos.runs.start({ jobId: job.id, role: 'echo', harness: adapter.name });
    const spec: JobSpec = {
      jobId: job.id, runId, role: 'echo' as Role, workdir: '', systemPrompt: '',
      input: JSON.stringify({
        message: p.message ?? 'hello',
        fake: {
          delayMs: p.delay_ms ? Number(p.delay_ms) : 0,
          throws: p.crash ? 'scripted crash' : undefined,
          envelope: {
            schema_version: '1', role: 'echo', job_id: job.id,
            outcome,
            refusal: outcome === 'refused' ? { code: 'ECHO_REFUSED', reason: 'scripted refusal' } : null,
            result: { echo: p.message ?? 'hello' },
            notes_for_humans: null,
          },
        },
      }),
      resultSchema: {}, mcpServers: [], allowedTools: [], model: null,
      timeoutMs: 60_000, maxSpendUsd: 0, env: {},
    };
    let res;
    try {
      res = await adapter.run(spec, ctx.signal);
    } catch (err) {
      ctx.db.repos.runs.finish(runId, { outcome: 'failed' });
      throw err;
    }
    const env = res.envelope;
    const runOutcome = res.exit === 'timeout' ? 'timeout' : env?.outcome ?? 'failed';
    ctx.db.repos.runs.finish(runId, {
      outcome: runOutcome, refusal_code: env?.refusal?.code ?? null, wall_ms: res.usage.wallMs,
      cost_usd: res.usage.costUsd ?? null, input_tokens: res.usage.inputTokens ?? null,
      output_tokens: res.usage.outputTokens ?? null, result_json: env ? JSON.stringify(env.result) : null,
    });
    ctx.log.info({ job: job.id, run: runId, outcome: runOutcome }, 'echo finished');
    if (runOutcome === 'timeout') throw new JobFailure('harness run timed out');
    if (!env || env.outcome === 'failed') throw new JobFailure(`echo run ended ${runOutcome}`);
    return { outcome: env.outcome, summary: `run ${runId}` };
  },
};
