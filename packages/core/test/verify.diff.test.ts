// The verifier's diff rules (technical design, "Fixer verification"): no_weakened_tests and scope,
// tested rule by rule without git.
import { describe, expect, it } from 'vitest';
import { globMatch, newDependencies, noWeakenedTests, parseUnifiedDiff, scope, SKIP_MARKERS, type FileChange } from '../src/index.ts';

const GLOBS = ['**/*.{test,spec}.*', '**/test_*.py', '**/*_test.go'];
const ch = (path: string, status: FileChange['status'] = 'M', o: Partial<FileChange> = {}): FileChange =>
  ({ status, path, oldPath: null, added: 1, removed: 1, binary: false, ...o });
const diffOf = (path: string, removed: string[], added: string[]) =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n${removed.map((l) => `-${l}`).join('\n')}\n${added.map((l) => `+${l}`).join('\n')}\n`;

describe('no_weakened_tests', () => {
  it('passes a PR that only adds a test and changes code', () => {
    const d = diffOf('src/a.test.ts', [], ["expect(save()).toBe(true);"]);
    expect(noWeakenedTests([ch('src/a.test.ts', 'A'), ch('src/a.ts')], parseUnifiedDiff(d), GLOBS).passed).toBe(true);
  });

  it('fails a deleted test file and a renamed test file', () => {
    expect(noWeakenedTests([ch('src/a.test.ts', 'D')], [], GLOBS)).toMatchObject({ passed: false });
    expect(noWeakenedTests([ch('tests/test_a.py', 'D')], [], GLOBS).detail).toContain('deleted test file tests/test_a.py');
    expect(noWeakenedTests([ch('src/b.ts', 'R', { oldPath: 'src/b.spec.ts' })], [], GLOBS).detail).toContain('renamed test file src/b.spec.ts');
  });

  it.each([['expect(total).toBe(96);'], ['assert total == 96'], ['total.should.equal(96)'], ['t.Errorf("got %d", total)'], ['assertEquals(96, total);']])(
    'fails a removed assertion line: %s', (line) => {
      const r = noWeakenedTests([ch('pkg/calc_test.go')], parseUnifiedDiff(diffOf('pkg/calc_test.go', [line], ['// removed'])), GLOBS);
      expect(r.passed).toBe(false);
      expect(r.detail).toContain('removed assertion');
    });

  it.each(SKIP_MARKERS.map((m) => [m]))('fails an added skip marker: %s', (m) => {
    const r = noWeakenedTests([ch('src/a.test.ts')], parseUnifiedDiff(diffOf('src/a.test.ts', ['x'], [`${m} something`])), GLOBS);
    expect(r).toMatchObject({ passed: false });
    expect(r.detail).toContain(`added skip marker ${m}`);
  });

  it('checks lines in test files only (a production comment saying "should" is not a test)', () => {
    const d = diffOf('src/a.ts', ['// this should never happen'], ['// cannot happen']);
    expect(noWeakenedTests([ch('src/a.ts')], parseUnifiedDiff(d), GLOBS).passed).toBe(true);
  });
});

describe('scope', () => {
  const base = { forbiddenPaths: ['.github/**', 'infra/**', '**/migrations/**', '**/*.env*'], maxChangedLines: 200, lockfiles: [] };

  it('passes a small change outside forbidden paths', () => {
    expect(scope({ ...base, changes: [ch('src/a.ts', 'M', { added: 3, removed: 1 })] })).toMatchObject({ passed: true, changedLines: 4, code: null });
  });

  it.each([['.github/workflows/ci.yml'], ['infra/main.tf'], ['db/migrations/0002.sql'], ['config/.env.production']])('fails forbidden path %s', (p) => {
    expect(scope({ ...base, changes: [ch(p)] })).toMatchObject({ passed: false, code: 'FORBIDDEN_AREA' });
  });

  it('a rename out of a forbidden path counts as touching it', () => {
    expect(scope({ ...base, changes: [ch('src/x.yml', 'R', { oldPath: '.github/x.yml' })] }).passed).toBe(false);
  });

  it('fails more than max_changed_lines', () => {
    expect(scope({ ...base, maxChangedLines: 10, changes: [ch('src/a.ts', 'M', { added: 8, removed: 3 })] }))
      .toMatchObject({ passed: false, code: 'TOO_LARGE', changedLines: 11 });
  });

  it('fails a new dependency in a lockfile, not a version bump of an existing one', () => {
    const lock = (deps: Record<string, string>) => JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(Object.entries(deps).map(([k, v]) => [`node_modules/${k}`, { version: v }])) });
    const bump = scope({ ...base, changes: [ch('package-lock.json')], lockfiles: [{ path: 'package-lock.json', base: lock({ react: '19.3.0' }), head: lock({ react: '19.3.1' }) }] });
    expect(bump.passed).toBe(true);
    const added = scope({ ...base, changes: [ch('package-lock.json')], lockfiles: [{ path: 'package-lock.json', base: lock({ react: '19.3.0' }), head: lock({ react: '19.3.0', 'left-pad': '1.3.0' }) }] });
    expect(added).toMatchObject({ passed: false, code: 'FORBIDDEN_AREA' });
    expect(added.detail).toContain('left-pad');
  });

  it('reads the common lockfile formats', () => {
    expect(newDependencies('bun.lock', '{ "packages": { "zod": ["zod@4.6.7", "", {}, "sha"] } }',
      '{ "packages": { "zod": ["zod@4.6.7", "", {}, "sha"], "@scope/x": ["@scope/x@1.0.0", "", {}, "sha"] } }')).toEqual(['@scope/x']);
    expect(newDependencies('yarn.lock', 'react@^19:\n  version "19"\n', 'react@^19:\n  version "19"\n"left-pad@^1":\n  version "1"\n')).toEqual(['left-pad']);
    expect(newDependencies('requirements.txt', 'flask==3.0\n', 'flask==3.1\nrequests==2.32\n')).toEqual(['requests']);
    expect(newDependencies('Cargo.lock', 'name = "serde"\n', 'name = "serde"\nname = "rand"\n')).toEqual(['rand']);
    expect(newDependencies('go.sum', 'golang.org/x/text v0.1 h1:x\n', 'golang.org/x/text v0.2 h1:y\ngithub.com/a/b v1 h1:z\n')).toEqual(['github.com/a/b']);
    expect(newDependencies('bun.lockb', 'a', 'b')).toEqual(['(binary lockfile bun.lockb changed)']);
  });
});

describe('globs', () => {
  it.each([
    ['**/*.{test,spec}.*', 'test/a.test.ts', true], ['**/*.{test,spec}.*', 'src/test.ts', false], ['**/test_*.py', 'test_x.py', true],
    ['.github/**', '.github/workflows/ci.yml', true], ['**/*.env*', '.env', true], ['**/*.env*', 'src/environment.ts', false],
  ] as const)('%s matches %s: %s', (g, p, want) => { expect(globMatch(g, p)).toBe(want); });
});
