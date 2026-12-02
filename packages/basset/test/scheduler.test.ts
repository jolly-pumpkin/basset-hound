import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { schedule, schedulerPid, startScheduler, stopScheduler } from '../src/scheduler.ts';
import { formatStatus, status } from '../src/status.ts';

const ok = (summary: string) => `printf '%s\\n' '{"role":"hunter","status":"ok","summary":"${summary}","finding_ids":[]}'`;

function setup(stub: string, cron = '* * * * * *', cap = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'basset-sched-'));
  writeFileSync(join(dir, 'stub.sh'), `cat > /dev/null; ${stub}`);
  const yaml = `target: { base_url: http://localhost:3999 }
harnesses: { stub: "sh ${join(dir, 'stub.sh')}" }
roles: { hunter: { harness: stub, model: m, schedule: "${cron}", daily_cap: ${cap} } }`;
  writeFileSync(join(dir, 'basset.yaml'), yaml);
  return parseConfig(yaml, join(dir, 'basset.yaml'));
}

test('schedule starts `basset run <role>` on time; the lock and cap still apply', async () => {
  const cfg = setup(`sleep 1.5; ${ok('tick')}`);
  const lines: string[] = [];
  const jobs = schedule(cfg, ['hunter'], (s) => { lines.push(s); });
  await Bun.sleep(4500);
  for (const j of jobs) j.stop();
  await Bun.sleep(2500);
  const runs = new Store(cfg.db).runs();
  // Ticks every second, but a run takes 1.5 s (lock) and the cap is 2.
  expect(runs.length).toBe(2);
  expect(runs.every((r) => r.status === 'ok' && r.summary === 'tick')).toBe(true);
  expect(lines[0]).toContain('hunter: "* * * * * *"');
}, 15_000);

test('start in the background, status while running, stop --now stops the run', async () => {
  const cfg = setup(`sleep 30; ${ok('never')}`, '* * * * * *', 1);
  const pid = await startScheduler(cfg, []);
  expect(schedulerPid(cfg)).toBe(pid);
  await expect(startScheduler(cfg, [])).rejects.toThrow(/already running/);
  let st = status(cfg, new Store(cfg.db));
  for (let i = 0; i < 50 && !st.roles[0]!.running_pid; i++) { await Bun.sleep(100); st = status(cfg, new Store(cfg.db)); }
  expect(st).toMatchObject({ scheduler_pid: pid, roles: [{ role: 'hunter', daily_cap: 1 }] });
  expect(st.roles[0]!.running_pid).toBeGreaterThan(0);
  expect(formatStatus(st)).toContain('hunter    RUNNING now');

  const stopped = stopScheduler(cfg, true);
  expect(stopped.scheduler).toBe(pid);
  expect(stopped.runs.hunter).toBe(st.roles[0]!.running_pid!);
  for (let i = 0; i < 50 && (schedulerPid(cfg) || status(cfg, new Store(cfg.db)).roles[0]!.running_pid); i++) await Bun.sleep(100);
  st = status(cfg, new Store(cfg.db));
  expect(st.scheduler_pid).toBeNull();
  expect(st.roles[0]!.last).toMatchObject({ status: 'stopped', summary: 'stopped by basset stop --now' });
  expect(formatStatus(st)).toContain('scheduler: stopped');
}, 20_000);

test('status: findings, review queue, precision, duplicate rate', () => {
  const cfg = setup(ok('x'));
  const s = new Store(cfg.db);
  const add = (title: string) => s.add({ title, severity: 'low', category: 'visual', url: 'http://x/a', steps: ['open'], actual: 'bad' }).id;
  const [a, b, c, d] = [add('A'), add('B'), add('C'), add('D')];
  for (const id of [a, b, c]) s.setStatus(id, 'confirmed', { actor: 'verifier', reason: 'replayed' });
  s.setStatus(d, 'duplicate', { actor: 'verifier', reason: 'same', duplicateOf: a });
  s.setStatus(a, 'approved', { actor: 'human' });
  s.setStatus(b, 'rejected', { actor: 'human', reason: 'meh' });
  const st = status(cfg, s);
  expect(st).toMatchObject({ findings: { approved: 1, rejected: 1, confirmed: 1, duplicate: 1 }, awaiting_review: 1, precision: 0.5, duplicate_rate: 0.25 });
  const text = formatStatus(st);
  expect(text).toContain('findings: confirmed 1, approved 1, duplicate 1, rejected 1');
  expect(text).toContain('1 awaiting your review: basset review');
  expect(text).toContain('precision 50%, duplicate rate 25%');
  expect(text).toContain('never run');
});
