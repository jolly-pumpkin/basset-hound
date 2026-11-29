// Harness conformance runner (technical design, "Conformance suite"). Each case runs 3 times;
// a case passes when at least 2 of 3 runs pass. `basset harness test <name> --report` writes
// pass rates, cost and wall time per case. A case that cannot run (CLI missing, not
// authenticated) is reported as `blocked`, never as a pass.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createContext, createLogger, McpHub, parseConfig, roleEnv, type Logger, recordTranscript, runOutcome, type CoreContext, type JobRow, type RunHandlers,
} from '@basset/core';
import { createAdapter, DockerSandbox, egressFor, LocalRunner, type HarnessRegistry, type ProcessRunner } from '@basset/harness';
import type { HarnessAdapter, HarnessResult, JobSpec, Role } from '@basset/plugin-api';
import { toJsonSchema } from '@basset/prompts';
import type { z } from 'zod';

export const RUNS_PER_CASE = 3;
export const PASSES_NEEDED = 2;

export interface CaseRun { pass: boolean; detail: string; costUsd: number | null; wallMs: number }

export interface CaseEnv {
  ctx: CoreContext;
  harness: string;
  /** Where harness CLIs run in this suite. */
  runner: 'local' | 'docker';
  /** Runs one agent job with a case-specific prompt and schema; records the run like runRole does. */
  runAgent(o: AgentCall): Promise<AgentOutcome>;
  /** A fresh adapter for this harness whose schemas resolve to `schema` (for cases that drive jobs). */
  adapterFor(schema: z.ZodType): HarnessAdapter;
  newJob(kind?: string, maxAttempts?: number): JobRow;
  spec(o: AgentCall & { job: JobRow; runId: string; mcp: JobSpec['mcpServers'] }): JobSpec;
  workdir(runId: string): string;
  /** The registry the suite was given (tests' scripted adapters); undefined for the real adapters. */
  harnessesOverride?: HarnessRegistry;
}

export interface AgentCall {
  role: Role;
  systemPrompt: string;
  input: string;
  schema: z.ZodType;
  allowedTools?: string[];
  handlers?: RunHandlers;
  timeoutMs?: number;
  maxSpendUsd?: number;
}

export interface AgentOutcome { job: JobRow; runId: string; result: HarnessResult; audit: { action: string; subject: string | null }[] }

export interface ConformanceCase {
  id: string;
  title: string;
  /** Needs fixtures/demo-app running at the suite's demo URL (blocked otherwise). */
  needsDemo?: boolean;
  run(env: CaseEnv): Promise<{ pass: boolean; detail: string; result?: HarnessResult }>;
}

export interface CaseReport {
  id: string; title: string; status: 'passed' | 'failed' | 'blocked';
  runs: CaseRun[]; passRate: number; costUsd: number | null; wallMsAvg: number; blockedReason?: string;
}

export interface SuiteReport {
  harness: string; version: string | null; runner: 'local' | 'docker'; startedAt: string; finishedAt: string;
  cases: CaseReport[]; passed: number; failed: number; blocked: number;
}

export interface SuiteOptions {
  harness: string;
  cases: ConformanceCase[];
  runner?: 'local' | 'docker';
  runs?: number;
  /** Adapter override (tests: stub CLIs). */
  adapterFactory?: (schemaFor: (role: string) => z.ZodType | undefined, runner: ProcessRunner, transcriptDir: string) => HarnessAdapter;
  /** Skip the health check (tests). */
  skipHealth?: boolean;
  log?: (line: string) => void;
  /** Base URL of the demo app, for cases that need it (H6, H7, H11). */
  demoBaseUrl?: string;
  coreLog?: Logger;
  /** Registry for job-driven cases (H6, H7, H11); default: the real adapters. */
  harnesses?: HarnessRegistry;
}

/** A throwaway deployment config pointing at the demo app. */
export function conformanceConfig(dir: string, baseUrl = 'http://localhost:3100', harness = 'claude-code', extra: Record<string, unknown> = {},
  env: Record<string, string> = {}) {
  const product = join(import.meta.dirname, '..', '..', 'fixtures', 'demo-app', 'product-context');
  return parseConfig({
    version: 1, name: 'conformance', db: join(dir, 'basset.db'),
    target: {
      base_url: baseUrl, allowed_hosts: [new URL(baseUrl).host],
      auth: { plugin: 'auth-form-login', options: { login_path: '/login' } },
      accounts: [
        { id: 'member', role: 'member', username: 'member@sink.test', password: '${DEMO_MEMBER_PASS}', email: 'member@sink.test' },
      ],
      denylist: { selectors: ['[data-danger]', 'button:has-text("Delete account")'], routes: ['/billing/cancel'] },
    },
    harness: { default: harness },
    crawl: { steps_per_run: 15 },
    evidence: { plugin: 'evidence-local', options: { dir: join(dir, 'evidence') } },
    product_context: {
      what_good_looks_like: join(product, 'what_good_looks_like.md'),
      known_quirks: join(product, 'known_quirks.md'),
      needs_design_call: join(product, 'needs_design_call.md'),
    },
    ...extra,
  }, { DEMO_MEMBER_PASS: process.env.DEMO_MEMBER_PASS ?? 'demo-member', ...env }).config;
}

export async function runSuite(o: SuiteOptions): Promise<SuiteReport> {
  const log = o.log ?? (() => {});
  const runnerKind = o.runner ?? 'docker';
  const dir = mkdtempSync(join(tmpdir(), `basset-conformance-${o.harness}-`));
  const config = conformanceConfig(dir, o.demoBaseUrl, o.harness);
  const startedAt = new Date().toISOString();
  const ctxBase = createContext(config, { runner: runnerKind, log: o.coreLog ?? createLogger({ level: 'silent' }), baseDir: dir,
    harnesses: o.harnesses });
  const mcp = ctxBase.mcp as McpHub;
  const transcriptDir = join(dir, 'transcripts');
  let schemaNow: z.ZodType | undefined;
  const schemaFor = () => schemaNow;
  const processRunner: ProcessRunner = runnerKind === 'local' ? new LocalRunner() : new DockerSandbox({
    imagePrefix: config.sandbox.image_prefix, cpus: config.sandbox.cpus, memoryMb: config.sandbox.memory_mb,
    egress: async (role) => egressFor(role as Role, { harness: o.harness, mcpHost: await mcp.publicHostPort() }),
  });
  const makeAdapter = (resolver: (role: string) => z.ZodType | undefined) => o.adapterFactory
    ? o.adapterFactory(resolver, processRunner, transcriptDir)
    : createAdapter(o.harness, { runner: processRunner, schemas: resolver, transcriptDir });
  const adapter = makeAdapter(schemaFor);

  let version: string | null = null;
  let blockedReason: string | null = null;
  if (!o.skipHealth) {
    const h = await adapter.health();
    version = h.version ?? null;
    if (!h.ok) blockedReason = `${o.harness} is not usable here: ${h.detail ?? 'health check failed'}`;
  }

  let jobSeq = 0;
  const env: CaseEnv = {
    ctx: ctxBase,
    harness: o.harness,
    runner: runnerKind,
    harnessesOverride: o.harnesses,
    newJob(kind = 'conformance', maxAttempts = 1) {
      jobSeq += 1;
      return ctxBase.queue.enqueue({ kind, dedupeKey: `${kind}:${Date.now()}:${jobSeq}`, createdBy: 'conformance', maxAttempts }).job;
    },
    workdir: (runId) => join(dir, 'work', runId),
    spec(c) {
      return {
        jobId: c.job.id, runId: c.runId, role: c.role, workdir: env.workdir(c.runId),
        systemPrompt: c.systemPrompt, input: c.input, resultSchema: toJsonSchema(c.schema),
        mcpServers: c.mcp, allowedTools: c.allowedTools ?? [], model: null,
        timeoutMs: c.timeoutMs ?? 180_000, maxSpendUsd: c.maxSpendUsd ?? 1,
        env: roleEnvFor(o.harness),
      };
    },
    adapterFor: (schema) => makeAdapter(() => schema),
    async runAgent(c) {
      const job = env.newJob();
      const promptHash = createHash('sha256').update(c.systemPrompt).digest('hex');
      ctxBase.db.repos.promptVersions.upsert({ hash: promptHash, role: c.role, templatePath: 'conformance' });
      const runId = ctxBase.db.repos.runs.start({ jobId: job.id, role: c.role, harness: o.harness, promptHash });
      const mcpEntry = await mcp.attach({ runId, jobId: job.id, role: c.role }, c.handlers);
      schemaNow = c.schema;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), c.timeoutMs ?? 180_000);
      let result: HarnessResult;
      try {
        result = await adapter.run(env.spec({ ...c, job, runId, mcp: [mcpEntry] }), ac.signal);
      } finally {
        clearTimeout(timer);
        mcp.detach(runId);
      }
      recordTranscript(ctxBase, runId, result.transcriptPath);
      ctxBase.db.repos.runs.finish(runId, {
        outcome: runOutcome(result), wall_ms: result.usage.wallMs, cost_usd: result.usage.costUsd ?? null,
        input_tokens: result.usage.inputTokens ?? null, output_tokens: result.usage.outputTokens ?? null,
        transcript_uri: result.transcriptPath ? pathToFileURL(result.transcriptPath).href : null,
        result_json: result.envelope ? JSON.stringify(result.envelope.result) : null,
      });
      const audit = ctxBase.db.all<{ action: string; subject: string | null }>(
        'SELECT action, subject FROM audit_log WHERE actor = :a ORDER BY id', { a: `job:${job.id}` });
      return { job, runId, result, audit };
    },
  };

  let demoReason: string | null = null;
  if (o.cases.some((c) => c.needsDemo)) {
    const demo = o.demoBaseUrl ?? 'http://localhost:3100';
    try { const r = await fetch(new URL('/login', demo), { signal: AbortSignal.timeout(5000) }); if (!r.ok) demoReason = `demo app at ${demo} answered ${r.status}`; } catch {
      demoReason = `demo app not reachable at ${demo} (start it with bun run demo)`;
    }
  }
  const reports: CaseReport[] = [];
  for (const c of o.cases) {
    const reason = blockedReason ?? (c.needsDemo ? demoReason : null);
    if (reason) {
      reports.push({ id: c.id, title: c.title, status: 'blocked', runs: [], passRate: 0, costUsd: null, wallMsAvg: 0, blockedReason: reason });
      log(`${c.id} ${c.title}: BLOCKED (${reason})`);
      continue;
    }
    const runs: CaseRun[] = [];
    for (let i = 0; i < (o.runs ?? RUNS_PER_CASE); i++) {
      const t0 = Date.now();
      let r: { pass: boolean; detail: string; result?: HarnessResult };
      try { r = await c.run(env); } catch (e) { r = { pass: false, detail: `error: ${(e as Error).message}` }; }
      runs.push({ pass: r.pass, detail: r.detail, costUsd: r.result?.usage.costUsd ?? null, wallMs: Date.now() - t0 });
      log(`${c.id} run ${i + 1}: ${r.pass ? 'pass' : 'FAIL'}: ${r.detail}`);
    }
    const passes = runs.filter((r) => r.pass).length;
    const needed = runs.length === RUNS_PER_CASE ? PASSES_NEEDED : Math.ceil((runs.length * PASSES_NEEDED) / RUNS_PER_CASE);
    const costs = runs.map((r) => r.costUsd).filter((x): x is number => x !== null);
    reports.push({
      id: c.id, title: c.title, status: passes >= needed ? 'passed' : 'failed', runs,
      passRate: passes / runs.length, costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
      wallMsAvg: Math.round(runs.reduce((a, r) => a + r.wallMs, 0) / runs.length),
    });
  }
  await mcp.close();
  ctxBase.db.close();
  return {
    harness: o.harness, version, runner: runnerKind, startedAt, finishedAt: new Date().toISOString(), cases: reports,
    passed: reports.filter((r) => r.status === 'passed').length,
    failed: reports.filter((r) => r.status === 'failed').length,
    blocked: reports.filter((r) => r.status === 'blocked').length,
  };
}

function roleEnvFor(harness: string): Record<string, string> {
  return roleEnv(harness);
}

export function reportMarkdown(r: SuiteReport): string {
  const usd = (x: number | null) => (x === null ? 'n/a' : `$${x.toFixed(4)}`);
  const lines = [
    `# Harness conformance: ${r.harness}`, '',
    `Version: ${r.version ?? 'unknown'} · runner: ${r.runner} · ${r.startedAt} to ${r.finishedAt}`, '',
    `Passed ${r.passed}, failed ${r.failed}, blocked ${r.blocked}. A case passes at ${PASSES_NEEDED} of ${RUNS_PER_CASE} runs.`, '',
    '| Case | Status | Pass rate | Cost | Avg wall time | Notes |', '| --- | --- | --- | --- | --- | --- |',
    ...r.cases.map((c) => `| ${c.id} ${c.title} | ${c.status} | ${c.runs.length ? `${Math.round(c.passRate * 100)}%` : '-'} | ` +
      `${usd(c.costUsd)} | ${c.runs.length ? `${(c.wallMsAvg / 1000).toFixed(1)} s` : '-'} | ` +
      `${cell(c.blockedReason ?? c.runs.find((x) => !x.pass)?.detail ?? '')} |`),
  ];
  return lines.join('\n') + '\n';
}

function cell(s: string): string {
  return s.split('|').join('\\|').split('\n').join(' ').slice(0, 160);
}

export function writeReport(r: SuiteReport, dir: string): { json: string; md: string } {
  mkdirSync(dir, { recursive: true });
  const stem = join(dir, `${r.harness}-${r.startedAt.replace(/[:.]/g, '-')}`);
  writeFileSync(`${stem}.json`, JSON.stringify(r, null, 2));
  writeFileSync(`${stem}.md`, reportMarkdown(r));
  return { json: `${stem}.json`, md: `${stem}.md` };
}

/** pids recorded in a transcript's exit events. */
export function transcriptPids(path: string): number[] {
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { basset?: string; pid?: number })
    .filter((e) => e.basset === 'exit' && typeof e.pid === 'number').map((e) => e.pid!);
}
