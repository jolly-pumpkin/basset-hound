// The `basset` command line. Exit codes: 0 success, 1 user error, 2 config invalid,
// 3 paused or killed, 4 job failed.
import { userInfo } from 'node:os';
import { Command, CommanderError } from 'commander';
import {
  assertSafeTarget, BassetError, configJsonSchema, createContext, CRAWL_MODES, defaultRegistry, deploymentSlots, discover, doctor, formatMetrics,
  metrics, parseSince, pluginsFor,
  JobFailedError, loadConfig, PausedError, renderPrompt, startDaemon, tick, UserError, WorkerPool,
  type CoreContext, type JobRow, type JobRegistry, type LoadedConfig,
} from '@basset/core';
import { ALL_CASES, reportMarkdown, runSuite, writeReport } from '@basset/conformance';
import { readTemplate, readModeBlocks, slotsIn, type PromptRole } from '@basset/prompts';
import { reviewMap, terminalPrompt } from './review.ts';
import { triage } from './triage.ts';

export interface Io {
  out(s: string): void;
  err(s: string): void;
}

export const processIo: Io = {
  out: (s) => process.stdout.write(s.endsWith('\n') ? s : s + '\n'),
  err: (s) => process.stderr.write(s.endsWith('\n') ? s : s + '\n'),
};

interface GlobalOpts { config: string; json?: boolean; as?: string }

const TERMINAL = new Set(['done', 'failed', 'dead', 'cancelled']);

function osUser(): string {
  try { return userInfo().username || 'unknown'; } catch { return process.env.USER ?? 'unknown'; }
}

function parseParam(value: string, acc: Record<string, unknown>): Record<string, unknown> {
  const i = value.indexOf('=');
  if (i <= 0) throw new UserError(`--param expects key=value, got '${value}'`);
  const k = value.slice(0, i); const raw = value.slice(i + 1);
  let v: unknown = raw;
  try { v = JSON.parse(raw); } catch { /* keep as string */ }
  return { ...acc, [k]: v };
}

function table(rows: Record<string, unknown>[], cols: string[]): string {
  if (!rows.length) return '(none)';
  const cell = (v: unknown) => (v === null || v === undefined ? '-' : String(v));
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (vals: string[]) => vals.map((v, i) => v.padEnd(widths[i]!)).join('  ').trimEnd();
  return [line(cols), ...rows.map((r) => line(cols.map((c) => cell(r[c]))))].join('\n');
}

export interface ProgramDeps {
  io?: Io;
  /** Answers interactive questions (tests); default reads the terminal. */
  prompt?: (question: string) => Promise<string>;
  registry?: () => JobRegistry;
  /** Override context creation (tests). */
  context?: (loaded: LoadedConfig) => CoreContext;
}

export function buildProgram(deps: ProgramDeps = {}): Command {
  const io = deps.io ?? processIo;
  const program = new Command('basset')
    .description('Hunts customer-visible UI and notification bugs, files them with proof, drafts fixes.')
    .option('--config <path>', 'path to basset.yaml', './basset.yaml')
    .option('--json', 'machine-readable output')
    .option('--as <name>', 'record board changes as human:<name> instead of the OS user')
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.out(s), writeErr: (s) => io.err(s) })
    .showHelpAfterError();

  const g = (): GlobalOpts => program.opts<GlobalOpts>();
  const human = () => `human:${g().as ?? osUser()}`;
  const emit = (data: unknown, text: () => string) => io.out(g().json ? JSON.stringify(data, null, 2) : text());
  const registry = deps.registry ?? defaultRegistry;

  const withContext = async <T>(fn: (ctx: CoreContext, loaded: LoadedConfig) => Promise<T> | T,
    opts: { runner?: 'docker' | 'local' } = {}): Promise<T> => {
    const loaded = loadConfig(g().config);
    const ctx = deps.context ? deps.context(loaded)
      : createContext(loaded.config, { secrets: loaded.secrets, baseDir: loaded.dir, runner: opts.runner });
    try {
      return await fn(ctx, loaded);
    } finally {
      await ctx.mcp?.close();
      ctx.db.close();
    }
  };

  program.command('init')
    .description('Validate config, create basset.db, run migrations, check plugins, run discovery, print next steps')
    .option('--no-explore', 'skip the breadth-first crawl and explore calls (seeds, sitemap and route sources only)')
    .option('--runner <r>', 'where the explore role runs: docker (default) or local', 'docker')
    .action((opts: { explore: boolean; runner: string }) => {
      if (opts.runner !== 'docker' && opts.runner !== 'local') throw new UserError('--runner must be docker or local');
      return withContext(async (ctx, loaded) => {
        assertSafeTarget(ctx.config);
        const versions = ctx.db.appliedVersions();
        const plugins = await pluginsFor(ctx);
        const checks: { name: string; ok: boolean; detail: string }[] = [];
        for (const [kind, ref] of [['auth', ctx.config.target.auth], ['evidence', ctx.config.evidence]] as const) {
          try { await plugins.create(kind, ref.plugin, ref.options); checks.push({ name: `${kind} ${ref.plugin}`, ok: true, detail: 'ok' }); } catch (e) {
            checks.push({ name: `${kind} ${ref.plugin}`, ok: false, detail: (e as Error).message });
          }
        }
        const failed = checks.filter((c) => !c.ok);
        if (failed.length) throw new UserError(`plugin checks failed: ${failed.map((c) => `${c.name}: ${c.detail}`).join('; ')}`);
        const { job } = ctx.queue.enqueue({ kind: 'map.explore', dedupeKey: `init:${Date.now()}`, createdBy: `cli:${g().as ?? osUser()}`, maxAttempts: 1 });
        ctx.db.run(`UPDATE jobs SET state = 'running', lease_owner = 'cli:init' WHERE id = :id`, { id: job.id });
        let r;
        try {
          r = await discover(ctx, { job, signal: new AbortController().signal, noExplore: !opts.explore });
          ctx.db.run(`UPDATE jobs SET state = 'done', lease_owner = NULL, finished_at = :at WHERE id = :id`, { id: job.id, at: new Date().toISOString() });
        } catch (e) {
          ctx.db.run(`UPDATE jobs SET state = 'failed', lease_owner = NULL, error = :err WHERE id = :id`, { id: job.id, err: (e as Error).message });
          throw e;
        }
        const routes = ctx.db.repos.routes.list();
        emit({ config: loaded.path, db: ctx.db.path, migrations: versions, plugins: checks, discovery: r, routes: routes.length }, () => [
          `config   ${loaded.path} (valid)`,
          `database ${ctx.db.path} (migrations ${versions.join(', ')})`,
          ...checks.map((c) => `plugin   ${c.name}: ${c.detail}`),
          ...r.notes.map((n) => `discovery ${n}`),
          `routes   ${routes.length} (${r.added} added, ${r.updated} updated; ${r.explored} page(s) explored, ${r.pages} visited)`,
          `denylist ${r.proposedDenylist} proposed control(s) waiting for review`,
          '',
          'Next steps:',
          '  basset map review          confirm routes, proposed denylist entries and candidate tasks',
          '  basset run crawl.ui --wait run one UI crawl',
          '  basset daemon              run the scheduler and workers',
        ].join('\n'));
      }, { runner: opts.runner });
    });

  const map = program.command('map').description('The site map: routes, candidate tasks, denylist proposals');
  map.command('list')
    .description('List routes')
    .option('--status <s>', 'pinned | active | discovered | gone | excluded')
    .action((opts: { status?: string }) => withContext((ctx) => {
      const rows = ctx.db.repos.routes.list(opts).map((r) => ({ ...r, tasks: (JSON.parse(r.tasks) as string[]).join('; ') }));
      emit(rows, () => table(rows as never, ['path_template', 'status', 'source', 'title', 'last_visited_at', 'tasks']));
    }));
  map.command('review')
    .description('Interactive review of routes, proposed denylist entries and candidate tasks; marks reviewed_at')
    .option('--all', 'also show routes reviewed before')
    .action((opts: { all?: boolean }) => withContext(async (ctx) => {
      const ask = deps.prompt ?? terminalPrompt(io);
      const r = await reviewMap(ctx, ask, io, { all: opts.all, actor: human() });
      emit(r, () => `reviewed ${r.routes} route(s); ${r.activated} denylist entr${r.activated === 1 ? 'y' : 'ies'} activated, ${r.rejected} rejected`);
    }));

  const config = program.command('config').description('Config utilities');
  config.command('schema')
    .description('Print the JSON Schema for basset.yaml')
    .action(() => io.out(JSON.stringify(configJsonSchema(), null, 2)));

  program.command('daemon')
    .description('Run the scheduler and workers until stopped (SIGTERM drains)')
    .action(() => withContext(async (ctx) => {
      assertSafeTarget(ctx.config);
      const d = startDaemon(ctx, registry());
      io.err(`basset daemon running (pid ${process.pid}); SIGTERM or Ctrl-C to drain and stop`);
      const onSignal = () => { io.err('draining: no new claims, waiting for running jobs'); void d.stop(); };
      process.once('SIGTERM', onSignal);
      process.once('SIGINT', onSignal);
      await d.stopped;
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    }));

  program.command('tick')
    .description('Enqueue due clock jobs and queue work, drain the queue, exit')
    .option('--max-seconds <n>', 'stop after this many seconds', (v) => Number(v))
    .action((opts: { maxSeconds?: number }) => withContext(async (ctx) => {
      assertSafeTarget(ctx.config);
      const r = await tick(ctx, registry(), { maxSeconds: opts.maxSeconds });
      emit(r, () => `tick: ${r.clock} clock job(s) enqueued, ${r.queued} queue job(s) enqueued, ran ${r.ranMs} ms`);
    }));

  program.command('run <kind>')
    .description('Enqueue one job; with --wait, stream its log and exit with its outcome')
    .option('--subject <s>', 'job subject (ticket, pr, route or surface id)')
    .option('--param <k=v>', 'job parameter (repeatable)', parseParam, {})
    .option('--priority <n>', 'claim priority', (v) => Number(v), 0)
    .option('--wait', 'wait for the job and exit with its outcome')
    .action((kind: string, opts: { subject?: string; param: Record<string, unknown>; priority: number; wait?: boolean }) =>
      withContext(async (ctx) => {
        const reg = registry();
        if (!reg.get(kind)) throw new UserError(`Unknown job kind '${kind}' (known: ${reg.kinds().join(', ')})`);
        const blocked = ctx.controls.blocked(kind);
        if (blocked) throw new PausedError(`Not enqueued: ${blocked}`);
        const { job, created } = ctx.queue.enqueue({ kind, subject: opts.subject ?? null, params: opts.param,
          priority: opts.priority, createdBy: `cli:${g().as ?? osUser()}` });
        if (!opts.wait) {
          emit({ job, created }, () => `${created ? 'enqueued' : 'already active'} ${job.kind} ${job.id}`);
          return;
        }
        io.err(`${created ? 'enqueued' : 'waiting on active'} ${job.kind} ${job.id}`);
        const final = await waitForJob(ctx, reg, job, io);
        emit({ job: final }, () => `${final.kind} ${final.id}: ${final.state}${final.error ? ` (${final.error})` : ''}`);
        if (final.state === 'cancelled') throw new PausedError(`job ${final.id} was cancelled`);
        if (final.state !== 'done') throw new JobFailedError(`job ${final.id} failed: ${final.error ?? final.state}`);
      }));

  program.command('jobs')
    .description('List jobs')
    .option('--state <s>').option('--kind <k>')
    .action((opts: { state?: string; kind?: string }) => withContext((ctx) => {
      const rows = ctx.db.repos.jobs.list(opts);
      emit(rows, () => table(rows as never, ['id', 'kind', 'subject', 'state', 'attempts', 'not_before', 'error']));
    }));

  program.command('inspect <type> <id>')
    .description('Show a job, run, ticket or pr with its runs, evidence and events')
    .action((type: string, id: string) => withContext((ctx) => {
      const r = ctx.db.repos;
      let data: Record<string, unknown>;
      switch (type) {
        case 'job': {
          const job = r.jobs.get(id); if (!job) throw new UserError(`No job ${id}`);
          const runs = r.runs.byJob(id);
          data = { job, runs, evidence: runs.flatMap((x) => r.evidence.byRun(x.id)) };
          break;
        }
        case 'run': {
          const run = r.runs.get(id); if (!run) throw new UserError(`No run ${id}`);
          data = { run, evidence: r.evidence.byRun(id), transcript: run.transcript_uri };
          break;
        }
        case 'ticket': {
          const ticket = r.tickets.get(id); if (!ticket) throw new UserError(`No ticket ${id}`);
          data = { ticket, events: r.tickets.events(id), verdicts: r.tickets.verdicts(id),
            prs: r.prs.list().filter((p) => p.ticket_id === id) };
          break;
        }
        case 'pr': {
          const pr = r.prs.get(id); if (!pr) throw new UserError(`No pr ${id}`);
          data = { pr, verifications: r.verifications.forPr(id) };
          break;
        }
        default: throw new UserError(`inspect expects job, run, ticket or pr (got '${type}')`);
      }
      io.out(JSON.stringify(data, null, 2));
    }));

  program.command('tickets')
    .description('List tickets')
    .option('--state <s>')
    .action((opts: { state?: string }) => withContext((ctx) => {
      const rows = ctx.db.repos.tickets.list(opts);
      emit(rows, () => table(rows as never, ['id', 'state', 'severity', 'surface', 'title']));
    }));

  program.command('prs')
    .description('List fixer PRs with verification status')
    .option('--state <s>')
    .action((opts: { state?: string }) => withContext((ctx) => {
      const rows = ctx.db.repos.prs.list(opts).map((p) => {
        const v = p.head_sha ? ctx.db.repos.verifications.forPr(p.id, p.head_sha) : [];
        const failed = v.filter((x) => !x.passed).map((x) => x.check_name);
        return { ...p, verification: !v.length ? 'not verified' : failed.length ? `failed: ${failed.join(', ')}` : 'passed' };
      });
      emit(rows, () => table(rows as never, ['id', 'ticket_id', 'number', 'state', 'revision_rounds', 'changed_lines', 'verification', 'url']));
    }));

  program.command('ticket <id> <action> [other]')
    .description('Gate 1 actions: approve | reject | wontfix | dup <other> | reopen')
    .option('--reason <r>', 'why (required for reject)')
    .action((id: string, action: string, other: string | undefined, opts: { reason?: string }) => withContext((ctx) => {
      const actor = human();
      let t;
      switch (action) {
        case 'approve': case 'reject': case 'wontfix':
          t = ctx.board.decide(id, action, { actor, reason: opts.reason ?? null }); break;
        case 'dup':
          if (!other) throw new UserError('usage: basset ticket <id> dup <other>');
          t = ctx.board.decide(id, 'dup', { actor, reason: opts.reason ?? null, duplicateOf: other }); break;
        case 'reopen':
          t = ctx.board.reopen(id, actor, opts.reason ?? null); break;
        default:
          throw new UserError(`Unknown ticket action '${action}' (approve, reject, wontfix, dup, reopen)`);
      }
      emit(t, () => `${t.id} -> ${t.state}`);
    }));

  program.command('triage')
    .description("Walk tickets in triage: approve, won't fix, reject (false positive, with reason), duplicate of")
    .action(() => withContext(async (ctx) => {
      const ask = deps.prompt ?? terminalPrompt(io);
      const r = await triage(ctx, ask, io, { actor: human() });
      emit(r, () => `${r.reviewed} decided (${r.approved} approved, ${r.rejected} rejected, ${r.wont_fix} won't fix, ` +
        `${r.duplicates} duplicates), ${r.skipped} skipped`);
    }));

  program.command('metrics')
    .description('Print precision, duplicate rate, fixer yield, cost, human load, coverage')
    .option('--since <window>', 'window for precision and duplicate rate, e.g. 14d', '14d')
    .action((opts: { since?: string }) => withContext((ctx) => {
      const m = metrics(ctx.db, parseSince(opts.since));
      emit(m, () => formatMetrics(m));
    }));

  program.command('ui')
    .description('Serve the review UI on 127.0.0.1 (Gate 1 with evidence inline)')
    .option('--port <n>', 'port (default review_ui.port)')
    .action((opts: { port?: string }) => withContext(async (ctx) => {
      const { serveReviewUi } = await import('@basset/review-ui');
      const server = await serveReviewUi(ctx, { port: opts.port ? Number(opts.port) : ctx.config.review_ui.port, actor: human() });
      io.err(`review UI on ${server.url} (Ctrl-C to stop)`);
      await new Promise<void>((resolve) => {
        const stop = () => { void server.close().then(resolve); };
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
      });
    }));

  const pauseTarget = (ctx: CoreContext, target?: string) => {
    if (!target) return undefined;
    if (registry().get(target)) return { kind: target };
    if ((CRAWL_MODES as readonly string[]).includes(target) || ctx.config.crawl.modes.includes(target as never)) {
      return { mode: target };
    }
    throw new UserError(`'${target}' is neither a job kind nor a crawler mode`);
  };

  program.command('pause [target]')
    .description('Pause everything, one job kind, or one crawler mode')
    .action((target?: string) => withContext((ctx) => {
      const s = ctx.controls.pause(pauseTarget(ctx, target), human());
      emit(s, () => `paused: ${s.all ? 'everything' : [...s.kinds, ...s.modes.map((m) => `mode:${m}`)].join(', ')}`);
    }));

  program.command('resume [target]')
    .description('Resume everything (also clears the kill switch), one job kind, or one crawler mode')
    .action((target?: string) => withContext((ctx) => {
      const s = ctx.controls.resume(pauseTarget(ctx, target), human());
      const rest = [...(s.all ? ['everything'] : []), ...s.kinds, ...s.modes.map((m) => `mode:${m}`)];
      emit(s, () => (rest.length ? `still paused: ${rest.join(', ')}` : 'resumed'));
    }));

  program.command('kill')
    .description('Set the kill switch: cancel queued jobs, stop claims, SIGTERM running jobs')
    .action(() => withContext((ctx) => {
      ctx.controls.kill(human());
      const n = ctx.queue.cancelQueued('kill switch');
      emit({ cancelled: n }, () => `kill switch set; ${n} queued job(s) cancelled. Running jobs stop within one poll. ` +
        '`basset resume` clears it.');
    }));

  program.command('doctor')
    .description('Check config, db, plugins, harness CLIs, Docker, sinks and allowlists')
    .action(() => withContext(async (ctx, loaded) => {
      const checks = await doctor({ config: ctx.config, db: ctx.db, baseDir: loaded.dir, harnesses: ctx.harnesses });
      emit(checks, () => table(checks as never, ['status', 'name', 'detail']));
      const failed = checks.filter((c) => c.status === 'fail');
      if (failed.length) throw new UserError(`${failed.length} check(s) failed: ${failed.map((c) => c.name).join(', ')}`);
    }));

  const prompts = program.command('prompts').description('Role prompt templates');
  prompts.command('render <role>')
    .description('Print a rendered prompt and its hash, for review (job slots stay as {{placeholders}})')
    .option('--mode <m>', 'crawl_ui mode block to include')
    .option('--slot <k=v>', 'fill a job slot (repeatable)', parseParam, {})
    .action((role: string, opts: { mode?: string; slot: Record<string, unknown> }) => {
      const loaded = loadConfig(g().config);
      let template: string;
      try { template = readTemplate(role as PromptRole); } catch { throw new UserError(`No prompt for role '${role}'`); }
      const names = new Set(slotsIn(template));
      if (role === 'crawl_ui') for (const b of Object.values(readModeBlocks())) for (const n of slotsIn(b)) names.add(n);
      const fromDeployment = deploymentSlots(loaded.config);
      const slots: Record<string, string> = {};
      for (const n of names) if (!(n in fromDeployment)) slots[n] = `{{${n}}}`;
      for (const [k, v] of Object.entries(opts.slot)) slots[k] = String(v);
      const mode = role === 'crawl_ui' ? opts.mode ?? loaded.config.crawl.modes[0] : undefined;
      const r = renderPrompt(loaded.config, role, slots, { mode });
      emit(r, () => [`# role: ${r.role}${mode ? ` (mode ${mode})` : ''}`, `# template: ${r.templatePath}`, `# hash: ${r.hash}`, '',
        '## AGENTS.md / CLAUDE.md / GEMINI.md', r.systemPrompt.trimEnd(), '', '## prompt (input)', r.input.trimEnd()].join('\n'));
    });

  const harness = program.command('harness').description('Harness adapters');
  harness.command('test <name>')
    .description('Run the harness conformance suite against one adapter')
    .option('--report [dir]', 'write JSON and markdown reports (default ./conformance-reports)')
    .option('--runner <r>', 'docker (per-role sandboxes) or local (this machine)', 'docker')
    .option('--cases <ids>', 'comma-separated case ids (default: every built case)')
    .option('--runs <n>', 'runs per case (default 3; a case passes at 2 of 3)', (v) => Number(v))
    .option('--demo-url <url>', 'demo app base URL for H6, H7 and H11', 'http://localhost:3100')
    .action(async (name: string, opts: { report?: string | true; runner: string; cases?: string; runs?: number; demoUrl: string }) => {
      if (opts.runner !== 'docker' && opts.runner !== 'local') throw new UserError('--runner must be docker or local');
      const pool = ALL_CASES;
      const ids = opts.cases?.split(',').map((s) => s.trim().toUpperCase());
      const cases = ids ? pool.filter((c) => ids.includes(c.id)) : [...pool];
      if (ids && cases.length !== ids.length) {
        throw new UserError(`Unknown case(s): ${ids.filter((i) => !pool.some((c) => c.id === i)).join(', ')} (built: ${pool.map((c) => c.id).join(', ')})`);
      }
      const r = await runSuite({ harness: name, runner: opts.runner, cases, runs: opts.runs, demoBaseUrl: opts.demoUrl,
        log: (l) => io.err(l) });
      if (opts.report) {
        const files = writeReport(r, typeof opts.report === 'string' ? opts.report : './conformance-reports');
        io.err(`report: ${files.md}`);
      }
      emit(r, () => reportMarkdown(r));
      if (r.failed || r.blocked) throw new JobFailedError(`${name}: ${r.passed} passed, ${r.failed} failed, ${r.blocked} blocked`);
    });

  return program;
}

/** Waits for a job: polls if a live daemon will run it, else runs a worker for its kind here. */
async function waitForJob(ctx: CoreContext, reg: JobRegistry, job: JobRow, io: Io): Promise<JobRow> {
  const finished = (j: JobRow | undefined) =>
    !j || TERMINAL.has(j.state) || (j.state === 'queued' && j.attempts > 0 && j.error !== null);
  const current = () => ctx.db.repos.jobs.get(job.id);
  if (ctx.controls.isLive(ctx.controls.lock())) {
    let last = '';
    while (!finished(current())) {
      const s = current()!.state;
      if (s !== last) { io.err(`${job.id}: ${s}`); last = s; }
      await new Promise((r) => setTimeout(r, 250));
    }
  } else {
    const pool = new WorkerPool(ctx, reg, { kinds: [job.kind], pollMs: 100 });
    await pool.run({ until: () => finished(current()), stopWhenIdle: true });
    await pool.drain();
  }
  return current()!;
}

export async function main(argv: string[], deps: ProgramDeps = {}): Promise<number> {
  const io = deps.io ?? processIo;
  const program = buildProgram(deps);
  try {
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (err) {
    if (err instanceof CommanderError) {
      return err.code === 'commander.helpDisplayed' || err.code === 'commander.version' || err.exitCode === 0 ? 0 : 1;
    }
    if (err instanceof BassetError) {
      io.err(`basset: ${err.message}`);
      return err.exitCode;
    }
    io.err(`basset: ${(err as Error)?.stack ?? String(err)}`);
    return 1;
  }
}
