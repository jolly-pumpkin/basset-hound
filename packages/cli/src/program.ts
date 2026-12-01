// The `basset` command line. Exit codes: 0 success, 1 user error, 2 config invalid,
// 3 paused or killed, 4 job failed.
import { userInfo } from 'node:os';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError, Option } from 'commander';
import {
  assertSafeTarget, assertSessionDirSafe, authRef, clearSessions, loginAndSave, sessionStatus, BassetError, configJsonSchema, createContext, CRAWL_MODES, defaultRegistry, deploymentSlots, discover, doctor, formatMetrics,
  metrics, parseSince, pluginsFor, runProbe, runScout, runRepoScout, notesFor, importNotes, writeNotes, type ScoutSummary, type JobContext, type ProbeCheck, type ProbeOptions, type ProbeResult,
  assertDockerReachable, dockerUnavailable, openDbReadOnly, openDb, SANDBOXED_KINDS, SANDBOX_IMAGES,
  JobFailedError, loadConfig, PausedError, renderPrompt, startDaemon, tick, UserError, WorkerPool,
  type CoreContext, type JobRow, type JobRegistry, type LoadedConfig,
  accountScoutLines, accountSecretPath, createAccount, creationPaused, markRetiredByHand, ProvisionedAccounts, resumeCreation, retireAccount,
  runAccountScout, type AccountScoutSummary, type RetireResult,
} from '@basset/core';
import { ALL_CASES, reportMarkdown, runSuite, writeReport } from '@basset/conformance';
import { readTemplate, readModeBlocks, slotsIn, type PromptRole } from '@basset/prompts';
import { reviewFacts, reviewMap, terminalPrompt } from './review.ts';
import { triage } from './triage.ts';

export interface Io {
  out(s: string): void;
  err(s: string): void;
}

export const processIo: Io = {
  out: (s) => process.stdout.write(s.endsWith('\n') ? s : s + '\n'),
  err: (s) => process.stderr.write(s.endsWith('\n') ? s : s + '\n'),
};

interface GlobalOpts { config: string; json?: boolean; as?: string; runner?: string }

type Runner = 'docker' | 'local';
const RUNNERS: readonly Runner[] = ['docker', 'local'];

function parseRunner(v: string | undefined, flag = '--runner'): Runner | undefined {
  if (v === undefined) return undefined;
  if (!(RUNNERS as readonly string[]).includes(v)) throw new UserError(`${flag} must be docker or local (got '${v}')`);
  return v as Runner;
}

/** The docker/ directory with the sandbox Dockerfiles, next to the packages in this checkout. */
const DOCKER_DIR = fileURLToPath(new URL('../../../docker/', import.meta.url));

/** Local time as HH:MM, for retry times. */
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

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
  /** Replace the capability probe's outside calls (tests): browser, DNS, HTTP, git, Docker. */
  probe?: ProbeOptions['deps'];
}

/** The probe as `--json` prints it: every check, and the failed ones, with name, ok, detail and fix. */
function probeJson(p: ProbeResult) {
  const row = (c: ProbeCheck) => ({ name: c.name, ok: c.ok, detail: c.detail, fix: c.fix ?? null });
  return { checks: p.checks.map(row), failed: p.failed.map(row) };
}

export function buildProgram(deps: ProgramDeps = {}): Command {
  const io = deps.io ?? processIo;
  const program = new Command('basset')
    .description('Hunts customer-visible UI and notification bugs, files them with proof, drafts fixes.')
    .option('--config <path>', 'path to basset.yaml', './basset.yaml')
    .option('--json', 'machine-readable output')
    .option('--as <name>', 'record board changes as human:<name> instead of the OS user')
    .option('--runner <r>', 'where agent roles run for every command: docker (per-role sandboxes) or local (unsandboxed, for trying Basset); default sandbox.runner')
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.out(s), writeErr: (s) => io.err(s) })
    .showHelpAfterError();

  const g = (): GlobalOpts => program.opts<GlobalOpts>();
  program.hook('preAction', () => { parseRunner(g().runner); });
  const human = () => `human:${g().as ?? osUser()}`;
  /** `basset [--config <path>] [--runner local] ` for copyable next-step lines. */
  const nextStepPrefix = (runner: Runner) =>
    `basset ${g().config !== './basset.yaml' ? `--config ${g().config} ` : ''}${runner === 'local' ? '--runner local ' : ''}`;
  const emit = (data: unknown, text: () => string) => io.out(g().json ? JSON.stringify(data, null, 2) : text());
  const registry = deps.registry ?? defaultRegistry;

  let localNoticeShown = false;
  /** The runner: a per-command alias (hidden, one release), else --runner, else sandbox.runner, else docker. */
  const resolveRunner = (alias?: string, config?: LoadedConfig['config']): Runner => {
    const r = parseRunner(alias) ?? parseRunner(g().runner) ?? config?.sandbox.runner ?? 'docker';
    if (r === 'local' && !localNoticeShown) {
      localNoticeShown = true;
      io.err('runner: local (agents run unsandboxed on this machine)');
    }
    return r;
  };
  /** A hidden `--runner` alias on commands that had their own before the global one. */
  const runnerAlias = () => new Option('--runner <r>').hideHelp();
  /** Under the docker runner, refuse to start work when the daemon does not answer (exit 1, one line). */
  const needDocker = (ctx: CoreContext) => assertDockerReachable(ctx);

  const withContext = async <T>(fn: (ctx: CoreContext, loaded: LoadedConfig) => Promise<T> | T,
    opts: { runner?: string } = {}): Promise<T> => {
    const loaded = loadConfig(g().config);
    for (const w of loaded.warnings ?? []) io.err(`warning: ${w}`);
    const runner = resolveRunner(opts.runner, loaded.config);
    const ctx = deps.context ? deps.context(loaded)
      : createContext(loaded.config, { secrets: loaded.secrets, baseDir: loaded.dir, runner });
    try {
      return await fn(ctx, loaded);
    } finally {
      await ctx.mcp?.close();
      ctx.db.close();
    }
  };

  /** A job row the CLI runs by hand (init, scout), as a JobContext. */
  const cliJob = (ctx: CoreContext, kind: string, subject: string | null = null) => {
    const { job } = ctx.queue.enqueue({ kind, subject, dedupeKey: `cli:${kind}:${subject ?? ''}:${Date.now()}:${Math.random()}`, createdBy: `cli:${g().as ?? osUser()}`, maxAttempts: 1 });
    ctx.db.run(`UPDATE jobs SET state = 'running', lease_owner = 'cli' WHERE id = :id`, { id: job.id });
    const jc: JobContext = { ...ctx, job, params: {}, actor: `job:${job.id}`, signal: new AbortController().signal };
    const finish = (err?: Error) => ctx.db.run(`UPDATE jobs SET state = :s, lease_owner = NULL, finished_at = :at, error = :e WHERE id = :id`,
      { id: job.id, s: err ? 'failed' : 'done', at: new Date().toISOString(), e: err?.message ?? null });
    return { jc, finish };
  };

  /** Probe, then the scout per account role (and the repo scout when enabled). Returns printable lines. */
  const scoutAll = async (ctx: CoreContext, o: { roles: string[]; probeOnly?: boolean; repo?: boolean; reason: string; sandbox: boolean }) => {
    const lines: string[] = [];
    const { jc, finish } = cliJob(ctx, 'scout.refresh', o.roles.length === 1 ? o.roles[0]! : null);
    try {
      const probe = await runProbe(jc, { sandbox: o.sandbox, ...(deps.probe ? { deps: deps.probe } : {}) });
      for (const c of probe.checks) lines.push(`probe    ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}${c.ok || !c.fix ? '' : `\n         fix: ${c.fix}`}`);
      if (probe.failed.length) {
        finish(new Error('capability probe failed'));
        if (g().json) io.out(JSON.stringify(probeJson(probe), null, 2));
        throw new UserError(`the capability probe failed; nothing later runs on a broken setup:\n${lines.join('\n')}`);
      }
      const summaries: ScoutSummary[] = [];
      if (!o.probeOnly) {
        for (const role of o.roles) {
          const s = await runScout(jc, role, { reason: o.reason });
          summaries.push(s);
          lines.push(`scout    ${role}: ${s.outcome}${s.refusal ? ` (${s.refusal})` : ''}; ${s.proposed} proposed, ${s.activated.length} verified and active, ${s.unverified.length} waiting for review, ${s.rejected.length} rejected${s.loginActive ? '' : '; NO verified login'}`);
          for (const u of s.unverified) lines.push(`         unverified ${u.kind} ${u.key}: ${u.detail}`);
          for (const r of s.rejected) lines.push(`         rejected ${r.what}: ${r.reason}`);
        }
        if (o.repo && ctx.config.scout.repo_scout && ctx.config.fix) {
          const r = await runRepoScout(jc, { reason: o.reason });
          lines.push(`repo     ${r.outcome}; ${r.activated.length} command(s) verified, ${r.unverified.length} not verified, ${r.rejected.length} rejected`);
          for (const u of r.unverified) lines.push(`         unverified ${u.key}: ${u.detail}`);
        }
      }
      finish();
      return { lines, probe, summaries };
    } catch (e) {
      if (!(e instanceof UserError)) finish(e as Error);
      throw e;
    }
  };

  /** The account scout pass (design addendum 49) for each role; never throws for a role that fails. */
  const accountsPass = async (ctx: CoreContext, roles: string[], reason: string) => {
    const lines: string[] = [];
    const summaries: AccountScoutSummary[] = [];
    for (const role of roles) {
      const { jc, finish } = cliJob(ctx, 'scout.refresh', role);
      jc.params = { accounts: true, reason };
      try {
        const s = await runAccountScout(jc, role, { reason });
        summaries.push(s);
        lines.push(...accountScoutLines(s));
        for (const r of s.rejected) lines.push(`         rejected ${r.what}: ${r.reason}`);
        finish();
      } catch (e) {
        finish(e as Error);
        lines.push(`accounts ${role}: failed: ${(e as Error).message.split('\n')[0]}`,
          `accounts ${role}: account creation is optional; fix the above and rerun \`basset scout --accounts --role ${role}\``);
      }
    }
    return { lines, summaries };
  };

  program.command('init')
    .description('Validate config, create basset.db, run migrations, check plugins, run the scout (capability probe, then one scout run per account role), run discovery, then open the combined review')
    .option('--no-explore', 'skip the breadth-first crawl and explore calls (seeds, sitemap and route sources only)')
    .option('--no-scout', 'skip the scout (only when target.auth is configured; no notes slot is filled)')
    .option('--no-review', 'do not open the combined review at the end')
    .addOption(runnerAlias())
    .action((opts: { explore: boolean; scout: boolean; review: boolean; runner?: string }) => {
      parseRunner(opts.runner);
      return withContext(async (ctx, loaded) => {
        const runner = resolveRunner(opts.runner, ctx.config);
        assertSafeTarget(ctx.config);
        assertSessionDirSafe(ctx.config, ctx.baseDir ?? process.cwd());
        const versions = ctx.db.appliedVersions();
        const plugins = await pluginsFor(ctx);
        const checks: { name: string; ok: boolean; detail: string }[] = [];
        for (const [kind, ref] of [['auth', authRef(ctx.config)], ['evidence', ctx.config.evidence], ['notifier', ctx.config.notifier]] as const) {
          try { await plugins.create(kind, ref.plugin, ref.options); checks.push({ name: `${kind} ${ref.plugin}`, ok: true, detail: 'ok' }); } catch (e) {
            checks.push({ name: `${kind} ${ref.plugin}`, ok: false, detail: (e as Error).message });
          }
        }
        const failed = checks.filter((c) => !c.ok);
        if (failed.length) throw new UserError(`plugin checks failed: ${failed.map((c) => `${c.name}: ${c.detail}`).join('; ')}`);
        const scoutLines: string[] = [];
        if (opts.scout && ctx.config.scout.enabled) {
          const roles = [...new Set(ctx.config.target.accounts.map((a) => a.role))];
          if (runner === 'docker') await needDocker(ctx);
          const s = await scoutAll(ctx, { roles, reason: 'init', repo: true, sandbox: runner === 'docker' });
          scoutLines.push(...s.lines);
          const lost = s.summaries.filter((x) => !x.loginActive).map((x) => x.role);
          if (lost.length) {
            throw new UserError(`the scout could not verify how ${lost.join(', ')} sign(s) in, and target.auth is not configured:\n${scoutLines.join('\n')}\n`
              + 'Review its proposals with `basset notes review`, or configure target.auth (e.g. auth-form-login), then run basset init again.');
          }
          // Learned account creation (opt-in): one extra pass after the login scout. Optional, so init still succeeds without it.
          if (ctx.config.target.account_creation.enabled) {
            scoutLines.push(...(await accountsPass(ctx, ctx.config.target.account_creation.roles, 'init')).lines);
          }
        } else if (!ctx.config.target.auth) {
          throw new UserError('--no-scout needs target.auth: without the scout there is no verified login recipe for auth-recipe to replay');
        }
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
        const pre = nextStepPrefix(runner);
        emit({ config: loaded.path, db: ctx.db.path, migrations: versions, plugins: checks, scout: scoutLines, discovery: r, routes: routes.length }, () => [
          `config   ${loaded.path} (valid)`,
          `database ${ctx.db.path} (migrations ${versions.join(', ')})`,
          ...checks.map((c) => `plugin   ${c.name}: ${c.detail}`),
          ...scoutLines,
          ...r.notes.map((n) => `discovery ${n}`),
          `routes   ${routes.length} (${r.added} added, ${r.updated} updated; ${r.explored} page(s) explored, ${r.pages} visited)`,
          `denylist ${r.proposedDenylist} proposed control(s) waiting for review`,
          '',
          'Next steps:',
          `  ${pre}map review          confirm routes, proposed denylist entries, candidate tasks and the scout's facts`,
          `  ${pre}run crawl.ui --wait run one UI crawl`,
          `  ${pre}daemon              run the scheduler and workers`,
        ].join('\n'));
        // basset init ends with one combined review (technical design, "Human review").
        if (opts.review && !g().json && (deps.prompt || process.stdin.isTTY)) {
          const ask = deps.prompt ?? terminalPrompt(io);
          const rv = await reviewMap(ctx, ask, io, { actor: human() });
          io.out(`reviewed ${rv.routes} route(s); ${rv.activated} denylist entr${rv.activated === 1 ? 'y' : 'ies'} activated, ${rv.rejected} rejected${rv.facts ? `; facts: ${rv.facts.approved} approved, ${rv.facts.rejected} rejected, ${rv.facts.edited} edited` : ''}`);
        }
      }, { runner: opts.runner });
    });

  program.command('scout')
    .description('Re-run the capability probe and, unless --probe-only, the scout for one or all account roles; new facts are proposed until verified')
    .option('--role <r>', 'one account role (default: every role in target.accounts)')
    .option('--probe-only', 'only the capability probe')
    .option('--repo', 'also run the repo scout (needs scout.repo_scout and fix)')
    .option('--accounts', 'only the account creation pass (target.account_creation), for --role or every role in account_creation.roles')
    .addOption(runnerAlias())
    .action((opts: { role?: string; probeOnly?: boolean; repo?: boolean; accounts?: boolean; runner?: string }) => withContext(async (ctx) => {
      const runner = resolveRunner(opts.runner, ctx.config);
      assertSafeTarget(ctx.config);
      assertSessionDirSafe(ctx.config, ctx.baseDir ?? process.cwd());
      if (opts.accounts) {
        const ac = ctx.config.target.account_creation;
        if (!ac.enabled) throw new UserError('account creation is off; set target.account_creation.enabled: true in basset.yaml first');
        if (opts.role && !ac.roles.includes(opts.role)) throw new UserError(`role ${opts.role} is not in target.account_creation.roles (${ac.roles.join(', ')})`);
        const r = await accountsPass(ctx, opts.role ? [opts.role] : ac.roles, 'manual');
        emit({ accounts: r.summaries }, () => r.lines.join('\n'));
        return;
      }
      const all = [...new Set(ctx.config.target.accounts.map((a) => a.role))];
      if (opts.role && !all.includes(opts.role)) throw new UserError(`no test account has role ${opts.role} (roles: ${all.join(', ')})`);
      if (runner === 'docker' && !opts.probeOnly) await needDocker(ctx);
      const s = await scoutAll(ctx, { roles: opts.role ? [opts.role] : all, probeOnly: opts.probeOnly, repo: opts.repo, reason: 'manual', sandbox: runner === 'docker' });
      emit(opts.probeOnly ? probeJson(s.probe) : { probe: s.probe, scout: s.summaries }, () => s.lines.join('\n'));
    }, { runner: opts.runner }));

  const notes = program.command('notes').description('The scout\'s notes (.basset/notes/) and facts');
  notes.command('show')
    .description('Print the rendered notes for an account role, as each role prompt receives them')
    .option('--role <r>', 'account role (default: the first account\'s)')
    .action((opts: { role?: string }) => withContext((ctx) => {
      const role = opts.role ?? ctx.config.target.accounts[0]?.role ?? null;
      const out = (['crawl_ui', 'crawl_notify', 'classify', 'fix'] as const).map((r) => ({ prompt_role: r, ...notesFor(ctx.db, ctx.config, r, role) }));
      emit({ account_role: role, notes: out }, () => out.map((o) => `## ${o.prompt_role} (account role ${role})\n${o.text}`).join('\n\n'));
    }));
  notes.command('review')
    .description('Review the scout\'s facts: activate (approve) or reject proposed ones, edit or reject active ones')
    .option('--role <r>', 'only this account role (and facts for all roles)')
    .action((opts: { role?: string }) => withContext(async (ctx) => {
      const r = await reviewFacts(ctx, deps.prompt ?? terminalPrompt(io), io, { actor: human(), role: opts.role });
      emit(r, () => `facts: ${r.approved} approved, ${r.rejected} rejected, ${r.edited} edited, ${r.kept} kept`);
    }));
  notes.command('import')
    .description('Read people\'s prose edits back from .basset/notes/ (prose only; facts change through notes review)')
    .action(() => withContext((ctx, loaded) => {
      const changed = importNotes(ctx.db, ctx.config, loaded.dir, loaded.secrets, human());
      writeNotes(ctx.db, ctx.config, loaded.dir, loaded.secrets);
      emit({ imported: changed }, () => changed.length ? `imported prose from ${changed.join(', ')}` : 'no prose changes');
    }));

  const auth = program.command('auth').description('Saved login sessions (target.session): log in now, show, clear');
  const pickAccounts = (ctx: CoreContext, o: { account?: string; role?: string }) => {
    const all = ctx.config.target.accounts;
    const picked = o.account ? all.filter((a) => a.id === o.account) : o.role ? all.filter((a) => a.role === o.role) : all;
    if (!picked.length) throw new UserError(o.account ? `no test account '${o.account}' in target.accounts` : `no test account has role ${o.role}`);
    return picked;
  };
  auth.command('login')
    .description('Log in now (headless, as a job does) and save the session, e.g. to approve an MFA push before leaving the daemon overnight')
    .option('--account <id>', 'one account (default: every account)')
    .option('--role <r>', 'every account with this role')
    .action((opts: { account?: string; role?: string }) => withContext(async (ctx) => {
      if (!ctx.config.target.session.reuse) {
        throw new UserError('saved sessions are off; set target.session.reuse: true in basset.yaml (and login_timeout_s: 120 for MFA push) first');
      }
      assertSafeTarget(ctx.config);
      assertSessionDirSafe(ctx.config, ctx.baseDir ?? process.cwd());
      const done: string[] = [];
      for (const a of pickAccounts(ctx, opts)) {
        await loginAndSave(ctx, a.id, human());
        done.push(a.id);
      }
      emit({ saved: done }, () => `saved session for ${done.join(', ')}`);
    }));
  auth.command('status')
    .description('Per account: whether a session is saved, its age and when it expires (never its contents)')
    .action(() => withContext((ctx) => {
      const rows = sessionStatus(ctx).map((r) => ({
        account: r.account, role: r.role, saved: r.saved ? (r.expired ? 'expired' : 'yes') : 'no',
        age_h: r.ageH === null ? '' : r.ageH.toFixed(1), expires_at: r.expiresAt?.toISOString() ?? '',
      }));
      emit({ reuse: ctx.config.target.session.reuse, accounts: rows },
        () => `${ctx.config.target.session.reuse ? '' : 'target.session.reuse is off: jobs log in every time\n'}${table(rows, ['account', 'role', 'saved', 'age_h', 'expires_at'])}`);
    }));
  auth.command('clear')
    .description('Delete saved sessions (also sign the account out at the IdP to revoke them there)')
    .option('--account <id>', 'one account (default: every account)')
    .option('--role <r>', 'every account with this role')
    .action((opts: { account?: string; role?: string }) => withContext((ctx) => {
      if (opts.account || opts.role) pickAccounts(ctx, opts);
      const cleared = clearSessions(ctx, { accountId: opts.account, role: opts.role }, human());
      emit({ cleared }, () => cleared.length ? `cleared ${cleared.join(', ')}` : 'no saved sessions to clear');
    }));

  const accounts = program.command('accounts').description('Test accounts Basset created (target.account_creation): create, list, retire');
  const needCreation = (ctx: CoreContext) => {
    if (!ctx.config.target.account_creation.enabled) throw new UserError('account creation is off; set target.account_creation.enabled: true in basset.yaml first');
  };
  accounts.command('create')
    .description('Create one account now by replaying the verified creation recipe (no model); prints its id, never its password')
    .requiredOption('--role <r>', 'the account role to create')
    .action((opts: { role: string }) => withContext(async (ctx) => {
      needCreation(ctx);
      assertSafeTarget(ctx.config);
      assertSessionDirSafe(ctx.config, ctx.baseDir ?? process.cwd());
      const { jc, finish } = cliJob(ctx, 'accounts.create', opts.role);
      try {
        const c = await createAccount(jc, opts.role, { handOut: true });
        finish();
        emit({ id: c.row.id, role: c.row.role, label: c.row.label, notify: Boolean(c.row.notify) },
          () => `created ${c.row.role} account ${c.row.id} (label ${c.row.label}); credentials are in ${accountSecretPath(ctx, c.row.id)} (mode 0600)${c.row.notify ? '' : '\nits email is not on the sink allowlist: Basset will never send it mail'}`);
      } catch (e) {
        finish(e as Error);
        throw new UserError((e as Error).message);
      }
    }));
  accounts.command('list')
    .description('Accounts Basset created: id, role, status, age, label and username (never passwords); orphans need removing by hand')
    .option('--all', 'include retired accounts')
    .action((opts: { all?: boolean }) => withContext((ctx) => {
      const now = ctx.clock.now().getTime();
      const rows = new ProvisionedAccounts(ctx.db).list().filter((r) => opts.all || r.status !== 'retired').map((r) => ({
        id: r.id, role: r.role, status: r.status, age_h: ((now - Date.parse(r.created_at)) / 3_600_000).toFixed(1), label: r.label,
        username: r.username ?? '', notify: r.notify ? 'yes' : 'no',
      }));
      const orphans = rows.filter((r) => r.status === 'orphaned' || r.status === 'retire_failed').length;
      const paused = creationPaused(ctx);
      emit({ accounts: rows, paused }, () => [table(rows, ['id', 'role', 'status', 'age_h', 'label', 'username', 'notify']),
        ...(orphans ? [`${orphans} account(s) need removing by hand (find them by label or username), then \`basset accounts retire <id> --by-hand\``] : []),
        ...(paused ? [`account creation is paused: ${paused.reason} (\`basset accounts resume\`)`] : [])].join('\n'));
    }));
  accounts.command('retire [id]')
    .description('Retire an account Basset created by replaying the approved retire recipe (never a configured account)')
    .option('--expired', 'every account past target.account_creation.ttl_h (and exposed ones)')
    .option('--by-hand', 'you removed it in the app yourself: mark it retired and delete its credentials')
    .action((id: string | undefined, opts: { expired?: boolean; byHand?: boolean }) => withContext(async (ctx) => {
      if (!id && !opts.expired) throw new UserError('give an account id or --expired');
      if (opts.byHand) {
        if (!id) throw new UserError('--by-hand needs an account id');
        try { markRetiredByHand(ctx, id, human()); } catch (e) { throw new UserError((e as Error).message); }
        emit({ id, status: 'retired' }, () => `marked ${id} retired; its credentials file is deleted`);
        return;
      }
      needCreation(ctx);
      assertSafeTarget(ctx.config);
      const { jc, finish } = cliJob(ctx, 'accounts.maintain', null);
      try {
        const store = new ProvisionedAccounts(ctx.db);
        const ttl = ctx.config.target.account_creation.ttl_h * 3_600_000;
        const now = ctx.clock.now().getTime();
        const ids = id ? [id] : store.list({ status: ['live', 'exposed', 'pending', 'orphaned', 'retire_failed'] })
          .filter((r) => r.status === 'exposed' || now - Date.parse(r.created_at) > ttl).map((r) => r.id);
        const results: RetireResult[] = [];
        for (const x of ids) results.push(await retireAccount(jc, x));
        finish();
        emit({ results }, () => results.length ? results.map((r) => `${r.id}: ${r.status} (${r.detail})`).join('\n') : 'nothing to retire');
      } catch (e) {
        finish(e as Error);
        throw new UserError((e as Error).message);
      }
    }));
  accounts.command('resume')
    .description('Clear the pause a REAL_DATA refusal put on account creation')
    .action(() => withContext((ctx) => {
      const was = resumeCreation(ctx, human());
      emit({ resumed: was }, () => was ? 'account creation resumed' : 'account creation was not paused');
    }));

  const map = program.command('map').description('The site map: routes, candidate tasks, denylist proposals');
  map.command('list')
    .description('List routes')
    .option('--status <s>', 'pinned | active | discovered | gone | excluded')
    .action((opts: { status?: string }) => withContext((ctx) => {
      const rows = ctx.db.repos.routes.list(opts).map((r) => ({ ...r, tasks: (JSON.parse(r.tasks) as string[]).join('; ') }));
      emit(rows, () => table(rows as never, ['path_template', 'status', 'source', 'title', 'last_visited_at', 'tasks']));
    }));
  map.command('review')
    .description('Interactive review of routes, proposed denylist entries, candidate tasks, and the scout\'s facts and notes; approving activates proposed facts and marks reviewed_at')
    .option('--all', 'also show routes reviewed before')
    .action((opts: { all?: boolean }) => withContext(async (ctx) => {
      const ask = deps.prompt ?? terminalPrompt(io);
      const r = await reviewMap(ctx, ask, io, { all: opts.all, actor: human() });
      emit(r, () => `reviewed ${r.routes} route(s); ${r.activated} denylist entr${r.activated === 1 ? 'y' : 'ies'} activated, ${r.rejected} rejected${
        r.facts ? `; facts: ${r.facts.approved} approved, ${r.facts.rejected} rejected, ${r.facts.edited} edited` : ''}`);
    }));

  const config = program.command('config').description('Config utilities');
  config.command('schema')
    .description('Print the JSON Schema for basset.yaml')
    .action(() => io.out(JSON.stringify(configJsonSchema(), null, 2)));

  const sandbox = program.command('sandbox').description('The per-role Docker sandbox images');
  sandbox.command('build')
    .description(`Build the sandbox images from docker/*.Dockerfile, tagged <sandbox.image_prefix>/<name> (${SANDBOX_IMAGES.join(', ')})`)
    .option('--only <names>', `comma-separated subset of ${SANDBOX_IMAGES.join(',')}`)
    .action(async (opts: { only?: string }) => {
      const names = opts.only ? opts.only.split(',').map((x) => x.trim()).filter(Boolean) : [...SANDBOX_IMAGES];
      const unknown = names.filter((n) => !(SANDBOX_IMAGES as readonly string[]).includes(n));
      if (unknown.length) throw new UserError(`unknown image(s): ${unknown.join(', ')} (known: ${SANDBOX_IMAGES.join(', ')})`);
      const prefix = existsSync(g().config) ? loadConfig(g().config).config.sandbox.image_prefix : 'basset';
      if (!existsSync(DOCKER_DIR)) throw new UserError(`no docker/ directory at ${DOCKER_DIR}; run this from a Basset checkout`);
      await assertDockerReachable({ commands: { kind: 'docker' } as CoreContext['commands'] });
      const built: string[] = [];
      for (const n of names) {
        const tag = `${prefix}/${n}`;
        io.err(`building ${tag} from docker/${n}.Dockerfile`);
        const code = await streamCommand('docker', ['build', '-f', `${DOCKER_DIR}${n}.Dockerfile`, '-t', tag, DOCKER_DIR], io);
        if (code !== 0) throw new UserError(`docker build for ${tag} failed (exit ${code}); see the output above`);
        built.push(tag);
      }
      emit({ built }, () => `built ${built.join(', ')}`);
    });

  program.command('daemon')
    .description('Run the scheduler and workers until stopped (SIGTERM drains)')
    .action(() => withContext(async (ctx) => {
      assertSafeTarget(ctx.config);
      assertSessionDirSafe(ctx.config, ctx.baseDir ?? process.cwd());
      await needDocker(ctx);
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
      assertSessionDirSafe(ctx.config, ctx.baseDir ?? process.cwd());
      await needDocker(ctx);
      const r = await tick(ctx, registry(), { maxSeconds: opts.maxSeconds });
      emit(r, () => `tick: ${r.clock} clock job(s) enqueued, ${r.queued} queue job(s) enqueued, ran ${r.ranMs} ms`);
    }));

  program.command('run <kind>')
    .description('Enqueue one job; with --wait, stream its log and exit with its outcome')
    .option('--subject <s>', 'job subject (ticket, pr, route or surface id)')
    .option('--param <k=v>', 'job parameter (repeatable)', parseParam, {})
    .option('--priority <n>', 'claim priority', (v) => Number(v), 0)
    .option('--wait', 'wait for the job and exit with its outcome')
    .option('--now', 'an active job of this kind failed and waits to retry: run it now instead')
    .option('--new', 'an active job of this kind failed and waits to retry: cancel it and enqueue a fresh one')
    .action((kind: string, opts: { subject?: string; param: Record<string, unknown>; priority: number; wait?: boolean; now?: boolean; new?: boolean }) =>
      withContext(async (ctx) => {
        const reg = registry();
        if (!reg.get(kind)) throw new UserError(`Unknown job kind '${kind}' (known: ${reg.kinds().join(', ')})`);
        if (opts.now && opts.new) throw new UserError('--now and --new cannot be used together');
        const blocked = ctx.controls.blocked(kind);
        if (blocked) throw new PausedError(`Not enqueued: ${blocked}`);
        if (SANDBOXED_KINDS.includes(kind)) await needDocker(ctx);
        const enq = { kind, subject: opts.subject ?? null, params: opts.param, priority: opts.priority, createdBy: `cli:${g().as ?? osUser()}` };
        const stale = ctx.queue.active(ctx.queue.dedupeKeyFor(enq));
        if (stale && stale.state === 'queued' && stale.attempts > 0 && stale.error !== null) {
          if (opts.now) {
            ctx.queue.retryNow(stale.id);
            io.err(`retrying ${stale.kind} ${stale.id} now`);
          } else if (opts.new) {
            ctx.queue.cancel(stale.id, `replaced by a new job (${human()})`);
            io.err(`cancelled ${stale.kind} ${stale.id}`);
          } else {
            const at = failedAt(ctx, stale);
            const ago = at ? `${Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60_000))} min ago` : 'earlier';
            throw new UserError(`${stale.kind} ${stale.id} failed ${ago} and retries at ${hhmm(stale.not_before)}: ${stale.error.split('\n')[0]}\n`
              + 'Run it now with --now, or cancel it and start fresh with --new.');
          }
        }
        const { job, created } = ctx.queue.enqueue(enq);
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

  const jobs = program.command('jobs').description('List jobs (default), retry or cancel one');
  jobs.command('list', { isDefault: true })
    .description('List jobs; a failed job waiting to retry shows as "retrying <time>"')
    .option('--state <s>').option('--kind <k>')
    .action((opts: { state?: string; kind?: string }) => withContext((ctx) => {
      const rows = ctx.db.repos.jobs.list(opts);
      emit(rows, () => table(rows.map((j) => ({ ...j, state: displayState(j), error: j.error?.split('\n')[0] ?? null })) as never, ['id', 'kind', 'subject', 'state', 'attempts', 'not_before', 'error']));
    }));
  jobs.command('retry <id>')
    .description('Run a queued job now (clears its retry wait); use it after fixing what made it fail')
    .action((id: string) => withContext((ctx) => {
      const j = ctx.queue.retryNow(id);
      emit(j, () => `${j.kind} ${j.id} queued to run now${ctx.controls.isLive(ctx.controls.lock()) ? '' : ' (no daemon is running: basset tick or basset daemon runs it)'}`);
    }));
  jobs.command('cancel <id>')
    .description('Cancel a queued job (running jobs stop with basset kill)')
    .action((id: string) => withContext((ctx) => {
      const j = ctx.queue.cancel(id, `cancelled by ${human()}`);
      emit(j, () => `${j.kind} ${j.id} cancelled`);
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

  program.command('attach <job>')
    .description('Debug only: open the interactive session of a running job, when its adapter supports it (the interactive harness, in tmux)')
    .action((id: string) => withContext(async (ctx) => {
      const job = ctx.db.repos.jobs.get(id);
      if (!job) throw new UserError(`no job ${id}`);
      if (job.state !== 'running') throw new UserError(`job ${id} is ${job.state}; attach works only while a job is running`);
      const run = ctx.db.repos.runs.byJob(id).filter((r) => r.harness).at(-1);
      if (!run?.harness) throw new UserError(`job ${id} has no harness run yet`);
      const adapter = ctx.harnesses.get(run.harness);
      if (!adapter.attach) throw new UserError(`the ${run.harness} adapter cannot attach (only the interactive adapter can; set harness.roles.<role>.harness: interactive for a debug run)`);
      ctx.db.repos.audit.insert({ actor: human(), action: 'harness.attach', subject: id, detail: { harness: run.harness } });
      await adapter.attach(id);
    }, { runner: 'local' }));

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
    .description('Check config, db, plugins, harness CLIs, Docker, sinks and allowlists; never creates basset.db')
    .action(async () => {
      const loaded = loadConfig(g().config);
      for (const w of loaded.warnings ?? []) io.err(`warning: ${w}`);
      const runner = resolveRunner(undefined, loaded.config);
      const scratch = openDb(':memory:');
      const stateDb = openDbReadOnly(loaded.config.db);
      const ctx = deps.context ? { ...deps.context(loaded), db: scratch }
        : createContext(loaded.config, { db: scratch, secrets: loaded.secrets, baseDir: loaded.dir, runner });
      try {
        const checks = await doctor({ config: loaded.config, db: scratch, stateDb, baseDir: loaded.dir, harnesses: ctx.harnesses, runner });
        emit(checks, () => formatChecks(checks));
        const failed = checks.filter((c) => c.status === 'fail');
        if (failed.length) throw new UserError(`${failed.length} check(s) failed: ${failed.map((c) => c.name).join(', ')}`);
        if (!g().json) {
          const pre = nextStepPrefix(runner);
          io.out(['', 'Next steps:', stateDb ? `  ${pre}map list` : `  ${pre}init --no-scout --no-explore   create basset.db and the site map`].join('\n'));
        }
      } finally {
        await ctx.mcp?.close();
        scratch.close();
        stateDb?.close();
      }
    });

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
    .addOption(runnerAlias())
    .option('--cases <ids>', 'comma-separated case ids (default: every built case)')
    .option('--runs <n>', 'runs per case (default 3; a case passes at 2 of 3)', (v) => Number(v))
    .option('--demo-url <url>', 'demo app base URL for H6, H7 and H11', 'http://localhost:3100')
    .action(async (name: string, opts: { report?: string | true; runner?: string; cases?: string; runs?: number; demoUrl: string }) => {
      const runner = resolveRunner(opts.runner);
      const pool = ALL_CASES;
      const ids = opts.cases?.split(',').map((s) => s.trim().toUpperCase());
      const cases = ids ? pool.filter((c) => ids.includes(c.id)) : [...pool];
      if (ids && cases.length !== ids.length) {
        throw new UserError(`Unknown case(s): ${ids.filter((i) => !pool.some((c) => c.id === i)).join(', ')} (built: ${pool.map((c) => c.id).join(', ')})`);
      }
      const r = await runSuite({ harness: name, runner, cases, runs: opts.runs, demoBaseUrl: opts.demoUrl,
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
  // A failed attempt puts the job back in queued with an error; only an attempt made after we started counts,
  // so a job that failed before (and was retried with --now) runs instead of returning its old error.
  const startAttempts = job.attempts;
  const finished = (j: JobRow | undefined) =>
    !j || TERMINAL.has(j.state) || (j.state === 'queued' && j.attempts > startAttempts && j.error !== null);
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

/** Job state for tables: a queued job with failed attempts shows when it retries. */
function displayState(j: JobRow): string {
  return j.state === 'queued' && j.attempts > 0 ? `retrying ${hhmm(j.not_before)}` : j.state;
}

/** When a job's last attempt failed: its last run's end (or start). */
function failedAt(ctx: CoreContext, j: JobRow): string | null {
  const run = ctx.db.repos.runs.byJob(j.id).at(-1);
  return run?.ended_at ?? run?.started_at ?? null;
}

/** Doctor's table, with a `fix:` line under each warn and fail. */
function formatChecks(checks: { status: string; name: string; detail: string; fix?: string }[]): string {
  const w = Math.max(...checks.map((c) => c.name.length));
  return checks.map((c) => `${c.status.padEnd(4)}  ${c.name.padEnd(w)}  ${c.detail}${c.fix ? `\n${' '.repeat(8 + w)}fix: ${c.fix}` : ''}`).join('\n');
}

/** Runs a command with its output streamed line by line to stderr; resolves its exit code. */
function streamCommand(cmd: string, args: string[], io: Io): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const pipe = (s: NodeJS.ReadableStream) => {
      let buf = '';
      s.on('data', (c: Buffer) => { buf += c.toString(); let i; while ((i = buf.indexOf('\n')) >= 0) { io.err(buf.slice(0, i)); buf = buf.slice(i + 1); } });
      s.on('end', () => { if (buf) io.err(buf); });
    };
    pipe(child.stdout!); pipe(child.stderr!);
    child.on('error', (e) => reject(dockerUnavailable((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'docker command not found' : e.message)));
    child.on('close', (code) => resolve(code ?? 1));
  });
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
