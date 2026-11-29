// A thin wrapper over the git CLI for the fixer and the verifier (design addendum 23): the core
// clones the target repo and pushes basset/* branches on the Basset host. Credentials reach git
// only through GIT_ASKPASS and environment variables, never argv, a remote URL or a log line.
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASSET_BRANCH } from '@basset/plugin-api';

export interface GitRemote { url: string; username: string | null; password: string | null }

export class GitError extends Error {
  readonly args: string[];
  readonly code: number | null;
  readonly output: string;
  constructor(args: string[], code: number | null, output: string) {
    super(`git ${args[0]} failed (${code}): ${output.slice(-800)}`);
    this.args = args; this.code = code; this.output = output;
  }
}

const mask = (s: string, secret: string | null) => (secret && secret.length >= 4 ? s.split(secret).join('[REDACTED]') : s);

/** Runs git; `-c safe.directory=*` because sandbox containers (uid 10001) write into the checkout. */
export function git(cwd: string, args: string[], o: { remote?: GitRemote; input?: string; allowFail?: boolean } = {}): Promise<{ code: number; out: string }> {
  let askDir: string | null = null;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? tmpdir(),
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'Basset', GIT_AUTHOR_EMAIL: 'basset@localhost', GIT_COMMITTER_NAME: 'Basset', GIT_COMMITTER_EMAIL: 'basset@localhost',
  };
  if (o.remote?.password) {
    askDir = mkdtempSync(join(tmpdir(), 'basset-askpass-'));
    const script = join(askDir, 'askpass.sh');
    writeFileSync(script, '#!/bin/sh\ncase "$1" in Username*) printf "%s" "$BASSET_GIT_USERNAME" ;; *) printf "%s" "$BASSET_GIT_PASSWORD" ;; esac\n');
    chmodSync(script, 0o700);
    env.GIT_ASKPASS = script;
    env.BASSET_GIT_USERNAME = o.remote.username ?? 'x-access-token';
    env.BASSET_GIT_PASSWORD = o.remote.password;
  }
  const full = ['-c', 'safe.directory=*', '-c', 'core.hooksPath=/dev/null', ...args];
  return new Promise((resolve, reject) => {
    const child = spawn('git', full, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { out += c.toString(); });
    child.stdin.on('error', () => { /* git exited before reading stdin (EPIPE) */ });
    child.stdin.end(o.input ?? '');
    const done = (code: number | null) => {
      if (askDir) rmSync(askDir, { recursive: true, force: true });
      const text = mask(out, o.remote?.password ?? null);
      if (code === 0 || o.allowFail) resolve({ code: code ?? 1, out: text });
      else reject(new GitError(args, code, text));
    };
    child.on('error', () => done(127));
    child.on('close', done);
  });
}

const out = async (cwd: string, args: string[], o?: Parameters<typeof git>[2]) => (await git(cwd, args, o)).out.trim();

/** Clones `remote` into `dir` (which must not exist or be empty) and checks out `ref` (branch or sha). */
export async function cloneAt(remote: GitRemote, dir: string, ref: string): Promise<string> {
  await git(tmpdir(), ['clone', '--quiet', '--no-tags', remote.url, dir], { remote });
  await git(dir, ['checkout', '--quiet', '--detach', ref]).catch(async () => {
    await git(dir, ['fetch', '--quiet', 'origin', ref], { remote });
    await git(dir, ['checkout', '--quiet', '--detach', 'FETCH_HEAD']);
  });
  return revParse(dir, 'HEAD');
}

export const revParse = (dir: string, ref: string) => out(dir, ['rev-parse', '--verify', `${ref}^{commit}`]);

/** The checked-out branch name, or null when HEAD is detached. */
export async function currentBranch(dir: string): Promise<string | null> {
  const r = await git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
  return r.code === 0 ? r.out.trim() : null;
}

/** Local branches whose names match basset/*, with their head shas. */
export async function bassetBranches(dir: string): Promise<{ name: string; sha: string }[]> {
  const lines = (await out(dir, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/basset/'])).split('\n').filter(Boolean);
  return lines.map((l) => { const [name, sha] = l.split(' '); return { name: name!, sha: sha! }; });
}

export interface FileChange {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T';
  path: string;
  /** For renames and copies: the path on base. */
  oldPath: string | null;
  added: number;
  removed: number;
  binary: boolean;
}

/** Files changed between two commits (renames detected), with line counts. */
export async function changes(dir: string, base: string, head: string): Promise<FileChange[]> {
  const ns = (await out(dir, ['diff', '--name-status', '-M', '-z', base, head])).split('\0').filter((x) => x !== '');
  const files: FileChange[] = [];
  for (let i = 0; i < ns.length;) {
    const st = ns[i++]!;
    const code = st[0] as FileChange['status'];
    if (code === 'R' || code === 'C') { files.push({ status: code, oldPath: ns[i++]!, path: ns[i++]!, added: 0, removed: 0, binary: false }); }
    else files.push({ status: code, oldPath: null, path: ns[i++]!, added: 0, removed: 0, binary: false });
  }
  const num = (await out(dir, ['diff', '--numstat', '-M', '-z', base, head])).split('\0');
  for (let i = 0; i < num.length; i++) {
    const rec = num[i]!;
    if (!rec) continue;
    const [a, r, p] = rec.split('\t');
    let path = p ?? '';
    if (path === '') { i++; path = num[++i] ?? ''; }        // rename: "<a>\t<r>\t\0old\0new"
    const f = files.find((x) => x.path === path);
    if (!f) continue;
    if (a === '-') f.binary = true;
    else { f.added = Number(a); f.removed = Number(r); }
  }
  return files;
}

/** The unified diff between two commits (renames detected). */
export const unifiedDiff = (dir: string, base: string, head: string) => git(dir, ['diff', '-M', '--no-color', base, head]).then((r) => r.out);

/** A file's content at a commit, or null when it does not exist there. */
export async function showFile(dir: string, ref: string, path: string): Promise<string | null> {
  const r = await git(dir, ['show', `${ref}:${path}`], { allowFail: true });
  return r.code === 0 ? r.out : null;
}

/** Uncommitted changes in the working tree (tracked and untracked, honouring .git/info/exclude). */
export async function dirtyPaths(dir: string): Promise<string[]> {
  return (await out(dir, ['status', '--porcelain', '-z', '--untracked-files=all'])).split('\0').filter(Boolean).map((l) => l.slice(3));
}

export function assertBassetBranch(name: string): void {
  if (!BASSET_BRANCH.test(name)) throw new Error(`refusing branch '${name}': Basset only pushes basset/* branches`);
}

/** Pushes `sha` to refs/heads/<branch> on the remote (fast-forward only), after the basset/* check. */
export async function pushBranch(dir: string, remote: GitRemote, sha: string, branch: string): Promise<void> {
  assertBassetBranch(branch);
  await git(dir, ['push', '--quiet', '--no-verify', remote.url, `${sha}:refs/heads/${branch}`], { remote });
}
