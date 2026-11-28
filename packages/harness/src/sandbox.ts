// Per-role Docker sandboxes (technical design, "Security and sandboxing"). Each role gets an
// `--internal` Docker network whose only way out is an allowlisting egress proxy; containers run
// non-root with a read-only root filesystem, a writable workdir, --cap-drop=ALL, no Docker socket,
// CPU and memory limits, and are removed when the job ends. Containers receive only the role's
// credentials, as environment variables.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Role } from '@basset/plugin-api';
import type { Exit, ProcessRunner, ProcessSpec, RunningProcess } from './process.ts';

const run = promisify(execFile);

/** Which image each role runs in (docker/<image>.Dockerfile). */
export const ROLE_IMAGE: Record<Role, string> = {
  explore: 'crawl', crawl_ui: 'crawl', crawl_notify: 'crawl',
  classify: 'classify',
  fix: 'fix', revise: 'fix',
  // review_pr is not in the design's sandbox table; it reads a diff and calls the model only,
  // which is the classify sandbox's shape.
  review_pr: 'classify',
};

/** Model API hosts per harness. */
/**
 * Hosts each harness CLI talks to when it runs on its own login (no API keys). The login-refresh
 * hosts (console.anthropic.com, auth.openai.com) and ChatGPT's backend (chatgpt.com) are not yet
 * confirmed by a sandboxed run; docs/harness.md says how to check.
 */
export const MODEL_API_HOSTS: Record<string, string[]> = {
  'claude-code': ['api.anthropic.com:443', 'console.anthropic.com:443'],
  codex: ['api.openai.com:443', 'chatgpt.com:443', 'auth.openai.com:443'],
};

export interface EgressPolicy {
  /** host or host:port entries the role's proxy lets through. */
  hosts: string[];
}

/**
 * Egress per role, from the design's sandbox table: crawlers and classify reach only Basset's MCP
 * server and the model API. fix/revise add the code host; package registries are reachable only
 * during setup (not through this policy). verify reaches the code host's read API only.
 */
export function egressFor(role: Role | 'verify', opts: { harness: string; mcpHost: string | null; codeHost?: string[] }): EgressPolicy {
  const model = MODEL_API_HOSTS[opts.harness] ?? [];
  const mcp = opts.mcpHost ? [opts.mcpHost] : [];
  const code = opts.codeHost ?? ['github.com:443', 'api.github.com:443'];
  switch (role) {
    case 'explore': case 'crawl_ui': case 'crawl_notify': case 'classify': case 'review_pr':
      return { hosts: [...mcp, ...model] };
    case 'fix': case 'revise':
      return { hosts: [...mcp, ...model, ...code] };
    case 'verify':
      return { hosts: code.filter((h) => h.startsWith('api.')) };
  }
}

export interface SandboxOptions {
  imagePrefix?: string;          // sandbox.image_prefix
  cpus?: number;                 // sandbox.cpus
  memoryMb?: number;             // sandbox.memory_mb
  /** Allowed egress for a role (default: none). */
  egress?: (role: string) => EgressPolicy | Promise<EgressPolicy>;
  /** Override the image for every container (tests). */
  image?: string;
  /** Chain the egress proxy to this proxy (CI or corporate networks). */
  upstreamProxy?: string;
  docker?: string;
}

const PROXY_PORT = 3128;

export class DockerSandbox implements ProcessRunner {
  readonly kind = 'docker' as const;
  readonly #o: Required<Omit<SandboxOptions, 'image' | 'upstreamProxy'>> & Pick<SandboxOptions, 'image' | 'upstreamProxy'>;
  readonly #ready = new Map<string, Promise<void>>();

  constructor(opts: SandboxOptions = {}) {
    this.#o = {
      imagePrefix: opts.imagePrefix ?? 'basset', cpus: opts.cpus ?? 2, memoryMb: opts.memoryMb ?? 4096,
      egress: opts.egress ?? (() => ({ hosts: [] })), image: opts.image, upstreamProxy: opts.upstreamProxy,
      docker: opts.docker ?? 'docker',
    };
  }

  networkName(role: string): string { return `basset-${role}`; }

  proxyName(role: string, policy: EgressPolicy): string {
    const h = createHash('sha256').update(JSON.stringify([...policy.hosts].sort())).digest('hex').slice(0, 10);
    return `basset-egress-${role}-${h}`;
  }

  async #docker(args: string[]): Promise<string> {
    const { stdout } = await run(this.#o.docker, args, { maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
  }

  /** Creates the role's internal network and its egress proxy (idempotent). */
  async ensureRole(role: string): Promise<void> {
    const policy = await this.#o.egress(role);
    const key = `${role}:${this.proxyName(role, policy)}`;
    let p = this.#ready.get(key);
    if (!p) {
      p = this.#setup(role, policy);
      p.catch(() => this.#ready.delete(key));
      this.#ready.set(key, p);
    }
    return p;
  }

  async #setup(role: string, policy: EgressPolicy): Promise<void> {
    const net = this.networkName(role);
    try { await this.#docker(['network', 'inspect', net]); } catch {
      await this.#docker(['network', 'create', '--internal', '--label', 'basset=1', net]);
    }
    const name = this.proxyName(role, policy);
    // Stale proxies for this role with another policy are removed.
    const others = (await this.#docker(['ps', '-a', '--filter', `name=basset-egress-${role}-`, '--format', '{{.Names}}']))
      .split('\n').filter((n) => n && n !== name);
    for (const o of others) await this.#docker(['rm', '-f', o]).catch(() => '');
    const exists = await this.#docker(['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}']);
    if (exists !== name) {
      const args = ['run', '-d', '--name', name, '--label', 'basset=1', '--restart', 'unless-stopped',
        '--read-only', '--cap-drop=ALL', '--security-opt', 'no-new-privileges',
        '--add-host', 'host.docker.internal:host-gateway',
        '-e', `ALLOW_HOSTS=${policy.hosts.join(',')}`, '-e', `PORT=${PROXY_PORT}`];
      if (this.#o.upstreamProxy) args.push('-e', `UPSTREAM_PROXY=${this.#o.upstreamProxy}`);
      args.push(`${this.#o.imagePrefix}/egress-proxy`);
      await this.#docker(args);
      await this.#docker(['network', 'connect', '--alias', 'egress', net, name]);
    } else {
      await this.#docker(['start', name]).catch(() => '');
    }
  }

  /** Removes every network and proxy this sandbox created. */
  async teardown(): Promise<void> {
    const names = (await this.#docker(['ps', '-a', '--filter', 'label=basset=1', '--format', '{{.Names}}'])).split('\n').filter(Boolean);
    for (const n of names) await this.#docker(['rm', '-f', n]).catch(() => '');
    const nets = (await this.#docker(['network', 'ls', '--filter', 'label=basset=1', '--format', '{{.Name}}'])).split('\n').filter(Boolean);
    for (const n of nets) await this.#docker(['network', 'rm', n]).catch(() => '');
    this.#ready.clear();
  }

  /** The docker0 gateway address, where the host's MCP server must listen to be reachable. */
  async hostGateway(): Promise<string> {
    return this.#docker(['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}']);
  }

  containerArgs(spec: ProcessSpec, name: string): string[] {
    const role = spec.role ?? 'classify';
    const image = this.#o.image ?? `${this.#o.imagePrefix}/${ROLE_IMAGE[role as Role] ?? role}`;
    const proxy = `http://egress:${PROXY_PORT}`;
    const args = ['run', '--rm', '-i', '--name', name, '--label', 'basset-job=1',
      '--network', this.networkName(role),
      '--read-only', '--tmpfs', '/tmp:rw,exec,size=512m',
      '--cap-drop=ALL', '--security-opt', 'no-new-privileges',
      '--cpus', String(this.#o.cpus), '--memory', `${this.#o.memoryMb}m`,
      '--user', '10001:10001',
      '-v', `${spec.cwd}:${spec.cwd}:rw`, '-w', spec.cwd,
      '-e', `HTTPS_PROXY=${proxy}`, '-e', `HTTP_PROXY=${proxy}`, '-e', `https_proxy=${proxy}`, '-e', `http_proxy=${proxy}`,
      '-e', 'NO_PROXY=', '-e', 'no_proxy='];
    if (!('HOME' in spec.env)) args.push('-e', 'HOME=/tmp/home');
    // Values are passed through the docker CLI's environment, never on its command line.
    for (const k of Object.keys(spec.env)) args.push('-e', k);
    args.push('--entrypoint', spec.cmd, image, ...spec.args);
    return args;
  }

  spawn(spec: ProcessSpec, onLine: (stream: 'stdout' | 'stderr', line: string) => void): RunningProcess {
    const name = `basset-job-${randomBytes(6).toString('hex')}`;
    openForContainer(spec.cwd);
    let child: ReturnType<typeof spawn> | null = null;
    let killed: 'SIGTERM' | 'SIGKILL' | null = null;
    const exited = (async (): Promise<Exit> => {
      await this.ensureRole(spec.role ?? 'classify');
      if (killed) return { code: null, signal: killed };
      child = spawn(this.#o.docker, this.containerArgs(spec, name), {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', DOCKER_HOST: process.env.DOCKER_HOST ?? '', ...spec.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const split = (stream: 'stdout' | 'stderr') => {
        let buf = '';
        return { push: (c: Buffer) => { buf += c.toString(); let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(stream, buf.slice(0, i)); buf = buf.slice(i + 1); } },
          end: () => { if (buf) onLine(stream, buf); } };
      };
      const out = split('stdout'); const err = split('stderr');
      child.stdout!.on('data', out.push); child.stderr!.on('data', err.push);
      child.stdin!.on('error', () => {});
      child.stdin!.end(spec.stdin ?? '');
      return new Promise<Exit>((resolve) => {
        child!.on('error', () => resolve({ code: 127, signal: null }));
        child!.on('close', (code) => { out.end(); err.end(); resolve({ code, signal: killed }); });
      });
    })();
    return {
      get pid() { return child?.pid; },
      exited,
      kill: (signal) => {
        killed = signal;
        // The container, not just the docker CLI, gets the signal.
        execFile(this.#o.docker, ['kill', '--signal', signal, name], () => {});
        if (signal === 'SIGKILL') child?.kill('SIGKILL');
      },
    };
  }
}

/** The container user (uid 10001) must be able to write the bind-mounted workdir. */
function openForContainer(dir: string): void {
  if (!existsSync(dir)) return;
  const walk = (p: string) => {
    try { chmodSync(p, statSync(p).isDirectory() ? 0o777 : 0o666); } catch { /* not ours */ }
    if (statSync(p).isDirectory()) for (const e of readdirSync(p)) walk(join(p, e));
  };
  walk(dir);
}
