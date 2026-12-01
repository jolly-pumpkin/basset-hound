// Runs the target repo's own commands (setup, tests) for fix, revise and verify. Real jobs run them
// in sandboxes: the setup phase in the role's image on the registry-only network (design addendum
// 28), the verify checks in the verify image with no egress. LocalCommandRunner runs them on this
// machine; it serves tests and `--runner local` (trying Basset on the demo app; unsandboxed).
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { DockerSandbox, dockerUnavailableMessage, egressFor } from '@basset/harness';
import type { BassetConfig } from './config/schema.ts';
import { UserError } from './errors.ts';

export interface CommandResult { exit: number; output: string; timedOut: boolean }

export interface CommandRun {
  /** setup: install dependencies (registry egress only); check: a verify check (no egress). */
  phase: 'setup' | 'check';
  /** Image whose toolchain runs the command: the fix image (fix, revise) or the verify image. */
  image: 'fix' | 'verify';
  cmd: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface CommandRunner {
  readonly kind: 'docker' | 'local';
  run(r: CommandRun): Promise<CommandResult>;
}

const MAX_OUTPUT = 200_000;

export class LocalCommandRunner implements CommandRunner {
  readonly kind = 'local' as const;
  run(r: CommandRun): Promise<CommandResult> {
    return new Promise((resolve) => {
      const child = spawn('/bin/sh', ['-c', r.cmd], {
        cwd: r.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? tmpdir(), CI: '1' },
      });
      let output = '';
      const add = (c: Buffer) => { output = (output + c.toString()).slice(-MAX_OUTPUT); };
      child.stdout.on('data', add); child.stderr.on('data', add);
      let timedOut = false;
      const kill = () => {
        timedOut = true;
        try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* gone */ }
        setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref();
      };
      const t = setTimeout(kill, r.timeoutMs);
      r.signal?.addEventListener('abort', kill, { once: true });
      child.on('error', () => { clearTimeout(t); resolve({ exit: 127, output, timedOut }); });
      child.on('close', (code) => { clearTimeout(t); r.signal?.removeEventListener('abort', kill); resolve({ exit: code ?? 1, output, timedOut }); });
    });
  }
}

export class SandboxCommandRunner implements CommandRunner {
  readonly kind = 'docker' as const;
  readonly #sandbox: DockerSandbox;
  constructor(config: BassetConfig) {
    this.#sandbox = new DockerSandbox({
      imagePrefix: config.sandbox.image_prefix, cpus: config.sandbox.cpus, memoryMb: config.sandbox.memory_mb,
      unavailable: (d) => new UserError(dockerUnavailableMessage(d)),
      egress: (role) => egressFor(role as 'setup' | 'verify', { harness: '', mcpHost: null, registryHosts: config.sandbox.registry_hosts }),
    });
  }
  async run(r: CommandRun): Promise<CommandResult> {
    const res = await this.#sandbox.exec({ role: r.phase === 'setup' ? 'setup' : 'verify', image: r.image, cmd: r.cmd, cwd: r.cwd,
      timeoutMs: r.timeoutMs, signal: r.signal });
    return { ...res, output: res.output.slice(-MAX_OUTPUT) };
  }
}
