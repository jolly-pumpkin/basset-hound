// Process execution for harness CLIs. Real jobs use the DockerRunner (sandbox.ts); unit tests
// use LocalRunner with stub CLIs. Both hand the base adapter stdout line by line.
import { spawn } from 'node:child_process';

export interface ProcessSpec {
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: string;
  /** Role whose sandbox should run this process (DockerRunner picks image and network from it). */
  role?: string;
  /** Image to use instead of the role's (the setup phase runs in the fix or verify image). */
  image?: string;
}

export interface Exit { code: number | null; signal: string | null }

export interface RunningProcess {
  readonly pid: number | undefined;
  /** Called once per stdout line, then once per stderr line (prefixed by the runner's caller). */
  readonly exited: Promise<Exit>;
  kill(signal: 'SIGTERM' | 'SIGKILL'): void;
}

export interface ProcessRunner {
  readonly kind: 'local' | 'docker';
  spawn(spec: ProcessSpec, onLine: (stream: 'stdout' | 'stderr', line: string) => void): RunningProcess;
}

function lineSplitter(cb: (line: string) => void) {
  let buf = '';
  return {
    push(chunk: Buffer | string) {
      buf += chunk.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) { cb(buf.slice(0, i)); buf = buf.slice(i + 1); }
    },
    end() { if (buf) cb(buf); buf = ''; },
  };
}

/** Spawns directly on the host. Tests and `basset harness test --local` only. */
export class LocalRunner implements ProcessRunner {
  readonly kind = 'local' as const;
  spawn(spec: ProcessSpec, onLine: (stream: 'stdout' | 'stderr', line: string) => void): RunningProcess {
    const child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', ...spec.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,               // own process group, so kill() reaches grandchildren too
    });
    const out = lineSplitter((l) => onLine('stdout', l));
    const err = lineSplitter((l) => onLine('stderr', l));
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.stdin.on('error', () => { /* process exited before reading stdin */ });
    child.stdin.end(spec.stdin ?? '');
    const exited = new Promise<Exit>((resolve) => {
      child.on('error', () => resolve({ code: 127, signal: null }));
      child.on('close', (code, signal) => { out.end(); err.end(); resolve({ code, signal }); });
    });
    return {
      pid: child.pid,
      exited,
      kill(signal) {
        if (child.pid === undefined) return;
        try { process.kill(-child.pid, signal); } catch {
          try { child.kill(signal); } catch { /* already gone */ }
        }
      },
    };
  }
}

/** True while a process with this pid exists. */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
