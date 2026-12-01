// PR "the quickstart runs as written": the global --runner, Docker missing, doctor, stale retries, sandbox build.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { openDb } from '@basset/core';
import { main } from '../src/index.ts';

const ENV = { T_USER: 'member', T_PASS: 'demo-pass', BASSET_LOG_LEVEL: 'silent' };

let dir: string;
let bin: string;
const savedPath = process.env.PATH;

function writeConfig(name: string, extra: Record<string, unknown> = {}): string {
  const path = join(dir, name);
  writeFileSync(path, stringify({
    version: 1, name: 'runner-test', db: `./${name}.db`,
    target: {
      base_url: 'http://localhost:3100', allowed_hosts: ['localhost:3100'],
      auth: { plugin: 'auth-form-login', options: {} },
      accounts: [{ id: 'member', role: 'member', username: '${T_USER}', password: '${T_PASS}' }],
    },
    ...extra,
  }));
  return path;
}

async function cli(cfg: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = ''; let err = '';
  Object.assign(process.env, ENV);
  const code = await main(['--config', cfg, '--as', 'tester', ...args], { io: { out: (s) => { out += s + '\n'; }, err: (s) => { err += s + '\n'; } } });
  return { code, out, err };
}

/** A fake `docker` first on PATH: logs its argv to docker.log, prints `stderr`, exits `code`. */
function fakeDocker(code: number, stderr = ''): string {
  const log = join(bin, 'docker.log');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$@" >> '${log}'\n${stderr ? `echo '${stderr}' >&2\n` : ''}exit ${code}\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  rmSync(log, { force: true });
  process.env.PATH = `${bin}:${savedPath}`;
  return log;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'basset-runner-'));
  bin = join(dir, 'bin');
  mkdirSync(bin);
});
afterEach(() => { process.env.PATH = savedPath; });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('runner and Docker', () => {
  it('a missing Docker daemon is one user error line with the fix, no stack trace', async () => {
    fakeDocker(1, 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
    const cfg = writeConfig('docker.yaml');
    for (const args of [['run', 'crawl.ui', '--wait'], ['tick'], ['scout']]) {
      const r = await cli(cfg, ...args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.err).toBe("basset: Docker isn't reachable (Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?). "
        + 'Start Docker, or run with --runner local.\n');
      expect(r.err).not.toMatch(/\n\s+at /);
    }
  });

  it('--runner local works after the subcommand, skips Docker and says so once on stderr', async () => {
    const log = fakeDocker(1, 'no daemon');
    const cfg = writeConfig('local.yaml');
    const r = await cli(cfg, 'run', 'echo', '--wait', '--runner', 'local');
    expect(r.code, r.err).toBe(0);
    expect(r.err.match(/runner: local \(agents run unsandboxed on this machine\)/g)).toHaveLength(1);
    expect(existsSync(log)).toBe(false);
    expect((await cli(cfg, '--runner', 'vm', 'jobs')).err).toMatch(/--runner must be docker or local \(got 'vm'\)/);
  });

  it('sandbox.runner: local in the config is the default; the hidden per-command alias still works', async () => {
    fakeDocker(1, 'no daemon');
    const cfg = writeConfig('cfg-local.yaml', { sandbox: { runner: 'local' } });
    expect((await cli(cfg, 'tick', '--max-seconds', '1')).code).toBe(0);
    const docker = writeConfig('alias.yaml');
    const r = await cli(docker, 'init', '--no-scout', '--no-explore', '--no-review', '--runner', 'local');
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`basset --config ${docker} --runner local map review`);
  });
});

describe('doctor', () => {
  it('prints the runner first, skips Docker under local, gives every warn and fail a fix, and creates no db', async () => {
    const cfg = writeConfig('doctor.yaml');
    const r = await cli(cfg, '--json', '--runner', 'local', 'doctor');
    const checks = JSON.parse(r.out) as { name: string; status: string; detail: string; fix?: string }[];
    expect(checks[0]).toMatchObject({ name: 'runner', status: 'warn', detail: 'local (agents run unsandboxed on this machine)' });
    expect(checks.find((c) => c.name === 'docker')?.status).toBe('skip');
    expect(checks.find((c) => c.name === 'sandbox images')?.status).toBe('skip');
    expect(checks.find((c) => c.name === 'db')).toMatchObject({ status: 'ok', detail: 'not created yet (init creates it)' });
    for (const c of checks.filter((x) => x.status === 'warn' || x.status === 'fail')) expect(c.fix, c.name).toBeTruthy();
    expect(existsSync(join(dir, 'doctor.yaml.db'))).toBe(false);
    const text = await cli(cfg, '--runner', 'local', 'doctor');
    expect(text.out.split('\n')[0]).toMatch(/^warn {2}runner/);
    expect(text.out).toMatch(/\n {8,}fix: /);
  }, 60_000);

  it('checks only the harnesses the roles use, and points missing images at sandbox build', async () => {
    fakeDocker(0);
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\ncase "$1" in version) echo 27.0;; image) [ "$3" = "basset/crawl" ] && exit 0; exit 1;; esac\n`);
    const cfg = writeConfig('doctor-docker.yaml');
    const checks = JSON.parse((await cli(cfg, '--json', 'doctor')).out) as { name: string; status: string; fix?: string }[];
    expect(checks.filter((c) => c.name.startsWith('harness ')).map((c) => c.name)).toEqual(['harness claude-code']);
    expect(checks.find((c) => c.name === 'docker')?.status).toBe('ok');
    expect(checks.find((c) => c.name === 'sandbox images')).toMatchObject({ status: 'warn', fix: 'basset sandbox build --only classify,fix,verify,egress-proxy' });
  }, 60_000);
});

describe('stale retries', () => {
  it('run refuses to attach silently to a failed job waiting to retry; --now reruns it, --new replaces it', async () => {
    const cfg = writeConfig('retry.yaml', { sandbox: { runner: 'local' } });
    const failing = ['run', 'echo', '--wait', '--subject', 'stale', '--param', 'outcome=failed'];
    expect((await cli(cfg, ...failing)).code).toBe(4);
    const again = await cli(cfg, ...failing);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/basset: echo \S+ failed \d+ min ago and retries at \d\d?:\d\d.*: echo run ended failed/);
    expect(again.err).toMatch(/--now/);

    const jobs = await cli(cfg, 'jobs', '--kind', 'echo');
    expect(jobs.out).toMatch(/retrying \d\d?:\d\d/);

    const now = await cli(cfg, ...failing, '--now');
    expect(now.code).toBe(4);                  // it really ran again (and failed again), not the old error
    const db = openDb(join(dir, 'retry.yaml.db'));
    const row = db.get<{ id: string; attempts: number; state: string }>("SELECT id, attempts, state FROM jobs WHERE subject = 'stale'")!;
    db.close();
    expect(row).toMatchObject({ attempts: 2, state: 'dead' });

    // A fresh failure, then --new cancels it and runs a new job.
    expect((await cli(cfg, 'run', 'echo', '--wait', '--subject', 's2', '--param', 'outcome=failed')).code).toBe(4);
    const fresh = await cli(cfg, 'run', 'echo', '--wait', '--subject', 's2', '--new');
    expect(fresh.code, fresh.err).toBe(0);
    expect(fresh.err).toMatch(/cancelled echo/);
  });

  it('jobs retry and jobs cancel act on one queued job; jobs alone still lists', async () => {
    const cfg = writeConfig('jobs.yaml', { sandbox: { runner: 'local' } });
    await cli(cfg, 'run', 'echo', '--subject', 'q1');
    const [job] = JSON.parse((await cli(cfg, '--json', 'jobs', '--state', 'queued')).out) as { id: string }[];
    expect((await cli(cfg, 'jobs', 'retry', job!.id)).out).toMatch(/queued to run now/);
    expect((await cli(cfg, 'jobs', 'cancel', job!.id)).out).toMatch(/cancelled/);
    expect((await cli(cfg, 'jobs', 'cancel', job!.id)).code).toBe(1);
    expect((await cli(cfg, 'jobs', 'retry', 'nope')).code).toBe(1);
    expect((await cli(cfg, 'jobs')).out).toMatch(/cancelled/);
  });
});

describe('sandbox build', () => {
  it('builds each image from docker/<name>.Dockerfile with the prefix doctor expects', async () => {
    const log = fakeDocker(0);
    const cfg = writeConfig('build.yaml', { sandbox: { image_prefix: 'acme' } });
    const r = await cli(cfg, 'sandbox', 'build', '--only', 'crawl,egress-proxy');
    expect(r.code, r.err).toBe(0);
    const calls = readFileSync(log, 'utf8').trim().split('\n').filter((l) => l.startsWith('build'));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/^build -f \S+docker\/crawl\.Dockerfile -t acme\/crawl \S+docker\/$/);
    expect(calls[1]).toMatch(/-t acme\/egress-proxy/);
    expect((await cli(cfg, 'sandbox', 'build', '--only', 'nope')).err).toMatch(/unknown image\(s\): nope/);
  });
});
