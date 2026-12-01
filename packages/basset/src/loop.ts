// `basset loop`: runs each role on its schedule, for people without cron or launchd. Each tick spawns
// `basset run <role>` as a child process; the role's lock file skips a tick while the last run is still going.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { Cron } from 'croner';
import { ROLES, type Config, type Role } from './config.ts';

export function loop(cfg: Config, roles: Role[] = [...ROLES], log: (s: string) => void = (s) => { process.stderr.write(`basset loop: ${s}\n`); }): Cron[] {
  const bin = resolve(import.meta.dir, 'bin.ts');
  return roles.filter((r) => cfg.roles[r].harness).map((role) => {
    const job = new Cron(cfg.roles[role].schedule, () => {
      log(`starting ${role}`);
      const child = spawn(process.execPath, [bin, ...(cfg.path ? ['--config', cfg.path] : []), 'run', role], { stdio: ['ignore', 'ignore', 'inherit'] });
      child.on('close', (code) => log(`${role} finished (exit ${code})`));
    });
    log(`${role}: "${cfg.roles[role].schedule}", next at ${job.nextRun()?.toLocaleString()}`);
    return job;
  });
}
