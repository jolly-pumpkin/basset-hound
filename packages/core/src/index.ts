import { LocalCommandRunner, SandboxCommandRunner } from './commands.ts';
import { DockerSandbox, dockerUnavailableMessage, defaultHarnesses, InteractiveAdapter, egressFor, LocalRunner, type HarnessRegistry, type ProcessRunner } from '@basset/harness';
import type { Role } from '@basset/plugin-api';
import { join } from 'node:path';
import { dataDir } from './agent.ts';
import { McpHub } from './mcp.ts';
import { Board } from './board.ts';
import { systemClock, type Clock } from './clock.ts';
import type { BassetConfig } from './config/schema.ts';
import { Controls } from './control.ts';
import { UserError } from './errors.ts';
import { openDb, type Db } from './db/index.ts';
import type { CoreContext } from './jobs/types.ts';
import { createLogger, type Logger } from './log.ts';
import { Queue } from './queue.ts';

export * from './board.ts';
export * from './clock.ts';
export * from './config/load.ts';
export * from './config/schema.ts';
export * from './control.ts';
export * from './daemon.ts';
export * from './db/index.ts';
export * from './errors.ts';
export * from './ids.ts';
export * from './jobs/guard.ts';
export * from './jobs/hooks.ts';
export * from './jobs/registry.ts';
export * from './jobs/types.ts';
export * from './log.ts';
export * from './plugins.ts';
export * from './prompts.ts';
export * from './fingerprint.ts';
export * from './routes.ts';
export * from './browser.ts';
export * from './auth/sessions.ts';
export * from './discovery.ts';
export * from './jobs/crawl-ui.ts';
export * from './jobs/map-explore.ts';
export * from './jobs/probe-timing.ts';
export * from './jobs/classify.ts';
export * from './jobs/sync.ts';
export * from './jobs/crawl-notify.ts';
export * from './notify-runtime.ts';
export * from './sms-webhook.ts';
export * from './classify/candidates.ts';
export * from './classify/inputs.ts';
export * from './classify/repro.ts';
export * from './classify/stage1.ts';
export * from './classify/util.ts';
export * from './doctor.ts';
export * from './agent.ts';
export * from './codehost.ts';
export * from './commands.ts';
export * from './git.ts';
export * from './jobs/fix.ts';
export * from './jobs/revise.ts';
export * from './facts.ts';
export * from './scout/notes.ts';
export * from './scout/placeholders.ts';
export * from './scout/recipe.ts';
export * from './scout/probe.ts';
export * from './scout/run.ts';
export * from './scout/repo.ts';
export * from './notifier.ts';
export * from './scout/triggers.ts';
export * from './jobs/scout-refresh.ts';
export * from './jobs/digest.ts';
export * from './jobs/housekeeping.ts';
export * from './jobs/recheck.ts';
export * from './jobs/verify.ts';
export * from './verify/checks.ts';
export * from './verify/diff.ts';
export * from './verify/glob.ts';
export * from './verify/repro.ts';
export * from './verify/table.ts';
export * from './mcp.ts';
export * from './metrics.ts';
export * from './queue.ts';
export * from './runtime.ts';
export * from './scheduler.ts';
export * from './worker.ts';
export * from './accounts/provision.ts';
export * from './accounts/secrets.ts';
export * from './accounts/steps.ts';
export * from './accounts/store.ts';
export * from './accounts/validate.ts';
export * from './accounts/values.ts';
export * from './accounts/verify.ts';
export * from './jobs/accounts.ts';

export interface ContextOptions {
  db?: Db;
  harnesses?: HarnessRegistry;
  log?: Logger;
  clock?: Clock;
  secrets?: string[];
  /**
   * Where harness CLIs run: 'docker' (per-role sandboxes, the default for real jobs) or 'local'
   * (directly on this machine; development and `basset harness test --runner local` only).
   */
  runner?: 'docker' | 'local';
  mcp?: McpHub;
  baseDir?: string;
}

/** Job kinds that run an agent or sandboxed commands, so need Docker under the docker runner. */
export const SANDBOXED_KINDS: readonly string[] = ['map.explore', 'crawl.ui', 'crawl.notify', 'classify', 'fix', 'revise', 'verify', 'scout.refresh'];

/** The user-facing error for a Docker daemon that does not answer (no stack trace, exit 1). */
export const dockerUnavailable = (detail: string): UserError => new UserError(dockerUnavailableMessage(detail));

/**
 * Fails fast, with a one-line user error, when the context runs agents in Docker and the daemon
 * does not answer. A no-op for the local runner.
 */
export async function assertDockerReachable(ctx: Pick<CoreContext, 'commands'>, docker?: string): Promise<void> {
  if (ctx.commands?.kind !== 'docker') return;
  await new DockerSandbox({ unavailable: dockerUnavailable, ...(docker ? { docker } : {}) }).ping();
}

/** Harness registry whose adapters run in per-role Docker sandboxes (or locally). */
export function harnessesFor(config: BassetConfig, mcp: McpHub, runner: 'docker' | 'local' = 'docker'): HarnessRegistry {
  const transcriptDir = join(dataDir(config), 'transcripts');
  const local = new LocalRunner();
  const byHarness = new Map<string, ProcessRunner>();
  const runnerFor = (harness: string): ProcessRunner => {
    if (runner === 'local') return local;
    let r = byHarness.get(harness);
    if (!r) {
      r = new DockerSandbox({
        imagePrefix: config.sandbox.image_prefix, cpus: config.sandbox.cpus, memoryMb: config.sandbox.memory_mb,
        unavailable: dockerUnavailable,
        egress: async (role) => egressFor(role as Role, { harness, mcpHost: await mcp.publicHostPort() }),
      });
      byHarness.set(harness, r);
    }
    return r;
  };
  const reg = defaultHarnesses({ transcriptDir });
  const real = defaultHarnesses({ transcriptDir, runner: runnerFor('claude-code') });
  reg.register(real.get('claude-code'));
  reg.register(defaultHarnesses({ transcriptDir, runner: runnerFor('codex') }).get('codex'));
  reg.register(defaultHarnesses({ transcriptDir, runner: runnerFor('opencode') }).get('opencode'));
  reg.register(defaultHarnesses({ transcriptDir, runner: runnerFor('gemini') }).get('gemini'));
  // Debug only: runs on the host in tmux, and refuses the docker runner.
  reg.register(new InteractiveAdapter({ transcriptDir, runner: runner === 'docker' ? runnerFor('interactive') : local,
    inner: config.harness.interactive.inner, command: config.harness.interactive.command ?? undefined }));
  return reg;
}

export function createContext(config: BassetConfig, opts: ContextOptions = {}): CoreContext {
  const db = opts.db ?? openDb(config.db);
  const runner = opts.runner ?? 'docker';
  const mcp = opts.mcp ?? new McpHub(db, runner === 'docker'
    ? { resolveHost: () => new DockerSandbox({ unavailable: dockerUnavailable }).hostGateway(), publicHost: 'host.docker.internal' }
    : { host: '127.0.0.1' });
  return {
    mcp,
    baseDir: opts.baseDir ?? process.cwd(),
    db,
    queue: new Queue(db),
    board: new Board(db),
    controls: new Controls(db),
    config,
    harnesses: opts.harnesses ?? harnessesFor(config, mcp, runner),
    commands: runner === 'docker' ? new SandboxCommandRunner(config) : new LocalCommandRunner(),
    log: opts.log ?? createLogger({ secrets: opts.secrets, base: { deployment: config.name } }),
    clock: opts.clock ?? systemClock,
    secrets: opts.secrets ?? [],
  };
}
