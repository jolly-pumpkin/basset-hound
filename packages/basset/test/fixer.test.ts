import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { runRole } from '../src/runner.ts';

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

/** A repo with a bare origin, a config whose fixer harness is `stub`, and one approved finding. */
function setup(stub: string, testCommand = 'test -f ok.txt') {
  const dir = mkdtempSync(join(tmpdir(), 'basset-fix-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@localhost'); git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'ok.txt'), 'base\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
  git(dir, 'clone', '-q', '--bare', repo, join(dir, 'origin.git'));
  git(repo, 'remote', 'add', 'origin', join(dir, 'origin.git'));
  writeFileSync(join(dir, 'stub.sh'), `cat > /dev/null\n${stub}`);
  const yaml = `
target: { base_url: http://localhost:3999 }
repo: { path: repo, test_command: "${testCommand}", pr_command: "echo opened https://example.test/pr/7 {branch} {title}" }
harnesses: { stub: "sh ${join(dir, 'stub.sh')}" }
roles: { fixer: { harness: stub, model: m } }`;
  const cfg = parseConfig(yaml, join(dir, 'basset.yaml'));
  const store = new Store(cfg.db);
  const { id } = store.add({ title: 'Bio not saved', severity: 'high', category: 'functional', url: 'http://localhost:3999/p', steps: ['save'], actual: '500' });
  store.setStatus(id, 'confirmed', { actor: 'verifier', reason: 'r' });
  store.setStatus(id, 'approved', { actor: 'human', reason: 'go' });
  return { dir, repo, cfg, store, id };
}
const quiet = { log: () => undefined };
const ok = `printf '%s\\n' '{"role":"fixer","status":"ok","summary":"fixed it","finding_ids":[1]}'`;

describe('fixer run', () => {
  test('commits become a pushed branch and a draft PR; finding is pr_open', async () => {
    const { dir, repo, cfg, store, id } = setup(`test "$(git branch --show-current)" = basset/fix-1 || exit 9
echo fix > fix.txt && git add fix.txt && git -c user.email=a@b -c user.name=a commit -qm "Fix #1"
${ok}`);
    const r = await runRole(cfg, 'fixer', quiet);
    expect(r).toMatchObject({ status: 'ok' });
    expect(r.summary).toContain('https://example.test/pr/7');
    expect(store.get(id)).toMatchObject({ status: 'pr_open', pr_url: 'https://example.test/pr/7' });
    expect(git(join(dir, 'origin.git'), 'log', '--format=%s', '-1', 'basset/fix-1')).toBe('Fix #1');
    expect(existsSync(join(cfg.state_dir, 'worktrees', 'fix-1'))).toBe(false);
    expect(git(repo, 'branch', '--show-current')).toBe('main');
    expect((await runRole(cfg, 'fixer', quiet)).summary).toBe('no approved findings');
  });

  test('the agent refuses: finding refused with its reason, nothing pushed', async () => {
    const { dir, cfg, store, id } = setup(`basset finding set-status 1 refused --reason "product call: pricing"
printf '%s\\n' '{"role":"fixer","status":"refused","summary":"product call: pricing","finding_ids":[1]}'`);
    const r = await runRole(cfg, 'fixer', quiet);
    expect(r.status).toBe('refused');
    expect(store.get(id)).toMatchObject({ status: 'refused', reason: 'product call: pricing' });
    expect(git(join(dir, 'origin.git'), 'branch', '--list', 'basset/*')).toBe('');
  });

  test('no commits, or failing tests, are refused by the runner', async () => {
    const none = setup(ok);
    expect((await runRole(none.cfg, 'fixer', quiet)).status).toBe('error');
    expect(none.store.get(none.id)).toMatchObject({ status: 'refused', reason: 'the fixer made no commits' });

    const red = setup(`git rm -q ok.txt && git -c user.email=a@b -c user.name=a commit -qm "oops"\n${ok}`);
    expect((await runRole(red.cfg, 'fixer', quiet)).status).toBe('error');
    expect(red.store.get(red.id)!.reason).toContain('tests fail on the fix branch');
  });
});
