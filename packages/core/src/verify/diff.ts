// Deterministic diff checks (technical design, "Fixer verification"): no_weakened_tests and scope.
// Pure functions over a parsed diff, so every rule is unit-tested without git.
import type { FileChange } from '../git.ts';
import { matchesAny } from './glob.ts';

/** A removed line containing one of these is a removed assertion (design: expect(, assert, should, t.Error). */
export const ASSERTION_MARKERS: readonly RegExp[] = [/expect\(/, /\bassert/, /\bshould\b/, /\bt\.Error/];
/** An added line containing one of these is a new skip (design's list, verbatim). */
export const SKIP_MARKERS: readonly string[] = ['.skip(', 'xit(', 'xdescribe(', 'test.todo', '@pytest.mark.skip', '@unittest.skip', 't.Skip(',
  '@Disabled', '@Ignore'];

export interface DiffFile { path: string; oldPath: string | null; added: string[]; removed: string[] }

/** Parses `git diff` output into added and removed lines per file (by new path; old path for deletes). */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      cur = { path: m?.[2] ?? '', oldPath: m?.[1] ?? null, added: [], removed: [] };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) {
      if (line.startsWith('rename to ')) cur.path = line.slice('rename to '.length);
      if (line.startsWith('rename from ')) cur.oldPath = line.slice('rename from '.length);
      continue;
    }
    if (line.startsWith('+')) cur.added.push(line.slice(1));
    else if (line.startsWith('-')) cur.removed.push(line.slice(1));
  }
  return files;
}

export interface CheckOutcome { passed: boolean; detail: string }

/**
 * no_weakened_tests: deleted or renamed test files (by fix.test_globs); removed lines containing
 * assertion calls; added skip markers. Lines are checked in test files (design addendum 30): a
 * production line that happens to say "should" is not a test.
 */
export function noWeakenedTests(changes: FileChange[], diff: DiffFile[], testGlobs: readonly string[]): CheckOutcome {
  const hits: string[] = [];
  const isTest = (p: string | null) => p !== null && matchesAny(testGlobs, p);
  for (const c of changes) {
    if (c.status === 'D' && isTest(c.path)) hits.push(`deleted test file ${c.path}`);
    if (c.status === 'R' && isTest(c.oldPath)) hits.push(`renamed test file ${c.oldPath} -> ${c.path}`);
  }
  for (const f of diff) {
    if (!isTest(f.path) && !isTest(f.oldPath)) continue;
    for (const l of f.removed) if (ASSERTION_MARKERS.some((re) => re.test(l))) hits.push(`${f.oldPath ?? f.path}: removed assertion: ${l.trim().slice(0, 120)}`);
    for (const l of f.added) {
      const m = SKIP_MARKERS.find((s) => l.includes(s));
      if (m) hits.push(`${f.path}: added skip marker ${m}: ${l.trim().slice(0, 120)}`);
    }
  }
  return hits.length ? { passed: false, detail: hits.join('\n') } : { passed: true, detail: 'no deleted, renamed or skipped tests; no removed assertions' };
}

// ---- scope ---------------------------------------------------------------------------------

/** Lockfiles and how to list the dependency names they pin. null: a binary lockfile (any change counts). */
const LOCKFILES: { match: RegExp; names: ((text: string) => Set<string>) | null }[] = [
  { match: /(^|\/)(package-lock|npm-shrinkwrap)\.json$/, names: (t) => {
    const j = JSON.parse(t) as { packages?: Record<string, unknown>; dependencies?: Record<string, unknown> };
    const out = new Set<string>();
    for (const k of Object.keys(j.packages ?? {})) if (k) out.add(k.replace(/^.*node_modules\//, ''));
    for (const k of Object.keys(j.dependencies ?? {})) out.add(k);
    return out;
  } },
  { match: /(^|\/)bun\.lock$/, names: (t) => new Set([...t.matchAll(/\[\s*"((?:@[^/"@\s]+\/)?[^"@\s]+)@/g)].map((m) => m[1]!)) },
  { match: /(^|\/)bun\.lockb$/, names: null },
  { match: /(^|\/)yarn\.lock$/, names: (t) => new Set([...t.matchAll(/^"?((?:@[^/"@\s]+\/)?[^"@\s,]+)@/gm)].map((m) => m[1]!)) },
  { match: /(^|\/)pnpm-lock\.yaml$/, names: (t) => new Set([...t.matchAll(/^\s{2,4}'?\/?((?:@[^/'@\s]+\/)?[^'@\s(:]+)@/gm)].map((m) => m[1]!)) },
  { match: /(^|\/)requirements[^/]*\.txt$/, names: (t) => new Set([...t.matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9_.-]*)/gm)].map((m) => m[1]!.toLowerCase())) },
  { match: /(^|\/)(poetry\.lock|uv\.lock|Cargo\.lock)$/, names: (t) => new Set([...t.matchAll(/^name\s*=\s*"([^"]+)"/gm)].map((m) => m[1]!)) },
  { match: /(^|\/)Pipfile\.lock$/, names: (t) => {
    const j = JSON.parse(t) as { default?: Record<string, unknown>; develop?: Record<string, unknown> };
    return new Set([...Object.keys(j.default ?? {}), ...Object.keys(j.develop ?? {})]);
  } },
  { match: /(^|\/)go\.sum$/, names: (t) => new Set([...t.matchAll(/^(\S+)\s/gm)].map((m) => m[1]!)) },
  { match: /(^|\/)Gemfile\.lock$/, names: (t) => new Set([...t.matchAll(/^ {4}([^\s(]+) \(/gm)].map((m) => m[1]!)) },
  { match: /(^|\/)composer\.lock$/, names: (t) => new Set([...t.matchAll(/"name":\s*"([^"]+)"/g)].map((m) => m[1]!)) },
];

export const isLockfile = (path: string) => LOCKFILES.some((l) => l.match.test(path));

/** Dependency names a lockfile pins on head but not on base. */
export function newDependencies(path: string, base: string | null, head: string | null): string[] {
  const l = LOCKFILES.find((x) => x.match.test(path));
  if (!l || head === null) return [];
  if (!l.names) return base === head ? [] : [`(binary lockfile ${path} changed)`];
  let before: Set<string>;
  let after: Set<string>;
  try { before = base === null ? new Set() : l.names(base); after = l.names(head); } catch { return [`(unparseable lockfile ${path})`]; }
  return [...after].filter((n) => !before.has(n)).sort();
}

export interface ScopeInput {
  changes: FileChange[];
  forbiddenPaths: readonly string[];
  maxChangedLines: number;
  /** Lockfile contents on base and head, for every changed lockfile. */
  lockfiles: { path: string; base: string | null; head: string | null }[];
}

export interface ScopeOutcome extends CheckOutcome {
  changedLines: number;
  /** Which stop rule a violation corresponds to (the core's own refusal code for fix). */
  code: 'FORBIDDEN_AREA' | 'TOO_LARGE' | null;
}

/** scope: changed paths vs forbidden_paths; changed line count vs max_changed_lines; new dependencies in lockfiles. */
export function scope(i: ScopeInput): ScopeOutcome {
  const forbidden = i.changes.flatMap((c) => [c.path, c.oldPath].filter((p): p is string => p !== null && matchesAny(i.forbiddenPaths, p)));
  const changedLines = i.changes.reduce((n, c) => n + c.added + c.removed, 0);
  const deps = i.lockfiles.flatMap((l) => newDependencies(l.path, l.base, l.head).map((d) => `${l.path}: ${d}`));
  const problems: string[] = [];
  if (forbidden.length) problems.push(`forbidden path: ${[...new Set(forbidden)].join(', ')}`);
  if (deps.length) problems.push(`new dependency: ${deps.join(', ')}`);
  if (changedLines > i.maxChangedLines) problems.push(`too large: ${changedLines} changed lines (max ${i.maxChangedLines})`);
  const code = forbidden.length || deps.length ? 'FORBIDDEN_AREA' : changedLines > i.maxChangedLines ? 'TOO_LARGE' : null;
  return { passed: problems.length === 0, changedLines, code,
    detail: problems.length ? problems.join('\n') : `${i.changes.length} file(s), ${changedLines} changed line(s), no forbidden path or new dependency` };
}
