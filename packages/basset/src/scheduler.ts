// `basset start` / `basset stop`: a scheduler process that starts `basset run <role>` on each role's schedule, for
// people without cron or launchd. Its pid is in <state_dir>/scheduler.pid; each run's pid is in its role's lock file.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Cron } from 'croner';
import { ROLES, type Config, type Role } from './config.ts';

const BIN = resolve(import.meta.dir, 'bin.ts');
const pidFile = (cfg: Config) => join(cfg.state_dir, 'scheduler.pid');
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const cfgArgs = (cfg: Config) => (cfg.path ? ['--config', cfg.path] : []);

/** The pid in a pid or lock file, if that process is still running. */
export function livePid(path: string): number | null {
  if (!existsSync(path)) return null;
  const pid = Number(readFileSync(path, 'utf8'));
  return pid && alive(pid) ? pid : null;
}

export const schedulerPid = (cfg: Config) => livePid(pidFile(cfg));

/** Schedules the roles in this process (the scheduler itself, or a test). */
export function schedule(cfg: Config, roles: Role[] = [...ROLES], log: (s: string) => void = (s) => { process.stderr.write(`${new Date().toISOString()} ${s}\n`); }): Cron[] {
  return roles.filter((r) => cfg.roles[r].harness).map((role) => {
    const job = new Cron(cfg.roles[role].schedule, () => {
      log(`starting ${role}`);
      const child = spawn(process.execPath, [BIN, ...cfgArgs(cfg), 'run', role], { stdio: ['ignore', 'ignore', 'inherit'] });
      child.on('close', (code) => log(`${role} finished (exit ${code})`));
    });
    log(`${role}: "${cfg.roles[role].schedule}", next at ${job.nextRun()?.toLocaleString()}`);
    return job;
  });
}

/** `basset start --foreground`: be the scheduler until SIGTERM or Ctrl-C. Runs in progress finish on their own. */
export function runScheduler(cfg: Config, roles?: Role[]): void {
  const other = schedulerPid(cfg);
  if (other && other !== process.pid) throw new Error(`the scheduler is already running (pid ${other})`);
  mkdirSync(cfg.state_dir, { recursive: true });
  writeFileSync(pidFile(cfg), String(process.pid));
  const jobs = schedule(cfg, roles);
  const quit = () => { for (const j of jobs) j.stop(); rmSync(pidFile(cfg), { force: true }); process.exit(0); };
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);
}

/** `basset start`: the scheduler in the background, logging to <state_dir>/scheduler.log. */
export async function startScheduler(cfg: Config, roles: Role[]): Promise<number> {
  const running = schedulerPid(cfg);
  if (running) throw new Error(`the scheduler is already running (pid ${running})`);
  mkdirSync(cfg.state_dir, { recursive: true });
  const log = openSync(join(cfg.state_dir, 'scheduler.log'), 'a');
  const child = spawn(process.execPath, [BIN, ...cfgArgs(cfg), 'start', '--foreground', ...roles], { detached: true, stdio: ['ignore', log, log] });
  child.unref();
  for (let i = 0; i < 50 && schedulerPid(cfg) !== child.pid; i++) await Bun.sleep(100);
  if (schedulerPid(cfg) !== child.pid) throw new Error(`the scheduler did not start; see ${join(cfg.state_dir, 'scheduler.log')}`);
  return child.pid!;
}

/** `basset stop`: stops the scheduler; with `now`, also stops runs in progress (they record status "stopped"). */
export function stopScheduler(cfg: Config, now = false): { scheduler: number | null; runs: Record<string, number> } {
  const scheduler = schedulerPid(cfg);
  if (scheduler) process.kill(scheduler, 'SIGTERM');
  const runs: Record<string, number> = {};
  if (now) {
    for (const role of ROLES) {
      const pid = livePid(join(cfg.state_dir, 'locks', `${role}.lock`));
      if (pid) { process.kill(pid, 'SIGTERM'); runs[role] = pid; }
    }
  }
  return { scheduler, runs };
}
