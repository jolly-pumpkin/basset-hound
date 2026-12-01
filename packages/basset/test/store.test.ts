import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, routeTemplate, type NewFinding } from '../src/db.ts';

const BIN = join(import.meta.dir, '..', 'src', 'bin.ts');
const sample = (over: Partial<NewFinding> = {}): NewFinding => ({
  title: 'Display name reverts after reload', severity: 'high', category: 'functional', mode: 'functional',
  url: 'http://localhost:3100/settings', steps: ['Open /settings', 'Change display name, Save', 'Reload'],
  expected: 'New name persists', actual: 'Old name shows', evidence: ['evidence/r1/shot.png'], ...over,
});
const tmpDb = () => join(mkdtempSync(join(tmpdir(), 'basset-')), 'basset.db');

describe('store', () => {
  test('exact fingerprint match returns the existing id', () => {
    const s = new Store(':memory:');
    const a = s.add(sample(), 'r1');
    expect(a).toEqual({ id: 1, duplicate: false });
    expect(s.add(sample({ url: 'http://localhost:3100/settings?x=1', evidence: [] }))).toEqual({ id: 1, duplicate: true });
    expect(s.add(sample({ category: 'console' })).duplicate).toBe(false);
    expect(s.get(1)!.run_id).toBe('r1');
  });

  test('route templates ignore ids', () => {
    expect(routeTemplate('http://x/orders/123/items/9')).toBe(routeTemplate('http://x/orders/456/items/2'));
  });

  test('validates input', () => {
    const s = new Store(':memory:');
    expect(() => s.add(sample({ steps: [] }))).toThrow(/steps/);
    expect(() => s.add(sample({ severity: 'meh' }))).toThrow(/severity/);
    expect(() => s.add({ ...sample(), title: '' })).toThrow(/title/);
  });

  test('status transitions, role limits, reasons and verdicts', () => {
    const s = new Store(':memory:');
    const { id } = s.add(sample());
    const other = s.add(sample({ title: 'Another' })).id;
    expect(() => s.setStatus(id, 'approved', { actor: 'human' })).toThrow(/cannot move/);
    expect(() => s.setStatus(id, 'confirmed', { actor: 'hunter' })).toThrow(/hunter may not/);
    expect(() => s.setStatus(id, 'rejected', { actor: 'verifier' })).toThrow(/needs a reason/);
    expect(() => s.setStatus(other, 'duplicate', { actor: 'verifier', reason: 'same' })).toThrow(/--of/);
    s.setStatus(other, 'duplicate', { actor: 'verifier', reason: 'same', duplicateOf: id });
    s.setStatus(id, 'confirmed', { actor: 'verifier', reason: 'replayed' });
    expect(() => s.setStatus(id, 'approved', { actor: 'verifier' })).toThrow(/may not/);
    s.setStatus(id, 'approved', { actor: 'human', reason: 'yes' });
    s.setStatus(id, 'fixing', { actor: 'runner' });
    s.setStatus(id, 'pr_open', { actor: 'runner', prUrl: 'https://example.test/pr/1' });
    expect(s.get(id)!.pr_url).toBe('https://example.test/pr/1');
    expect(s.get(other)!.duplicate_of).toBe(id);
    expect(s.verdicts(id).map((v) => v.to_status)).toEqual(['confirmed', 'approved', 'fixing', 'pr_open']);
    expect(() => s.setStatus(id, 'new', { actor: 'verifier', force: true })).toThrow();
  });

  test('runs and the daily count', () => {
    const s = new Store(':memory:');
    s.startRun({ id: 'r1', role: 'hunter' });
    s.finishRun('r1', { status: 'ok', summary: 'done', findingIds: [1] });
    s.startRun({ id: 'r2', role: 'hunter' });
    s.finishRun('r2', { status: 'skipped' });
    expect(s.runsToday('hunter')).toBe(1);
    expect(s.runs()[0]!.id).toBeDefined();
  });
});

describe('agent CLI', () => {
  const run = (db: string, args: string[], opts: { stdin?: string; role?: string } = {}) => {
    const p = Bun.spawnSync(['bun', BIN, ...args], {
      stdin: opts.stdin ? Buffer.from(opts.stdin) : undefined,
      env: { ...process.env, BASSET_DB: db, BASSET_ROLE: opts.role ?? '', BASSET_RUN_ID: 'r_test', BASSET_CONFIG: '' },
    });
    return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString().trim() };
  };

  test('add from stdin, list, show, set-status', () => {
    const db = tmpDb();
    expect(JSON.parse(run(db, ['finding', 'add'], { stdin: JSON.stringify(sample()), role: 'hunter' }).out)).toEqual({ id: 1, duplicate: false });
    expect(JSON.parse(run(db, ['finding', 'add', JSON.stringify(sample())]).out)).toEqual({ id: 1, duplicate: true });
    expect(run(db, ['finding', 'list', '--status', 'new']).out).toContain('#1\tnew\thigh');
    const denied = run(db, ['finding', 'set-status', '1', 'approved'], { role: 'verifier' });
    expect(denied.code).toBe(1);
    expect(denied.err).toContain('verifier may not');
    expect(run(db, ['finding', 'set-status', '1', 'confirmed', '--reason', 'replayed twice'], { role: 'verifier' }).code).toBe(0);
    const shown = JSON.parse(run(db, ['finding', 'show', '#1', '--json']).out);
    expect(shown.status).toBe('confirmed');
    expect(shown.run_id).toBe('r_test');
    expect(shown.verdicts[0].actor).toBe('verifier');
    expect(run(db, ['finding', 'show', '1']).out).toContain('verifier: new -> confirmed (replayed twice)');
  });
});
