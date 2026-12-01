import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { loop } from '../src/loop.ts';

test('loop starts `basset run <role>` on the schedule; the lock and cap still apply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'basset-loop-'));
  writeFileSync(join(dir, 'stub.sh'), `cat > /dev/null; sleep 1.5; printf '%s\\n' '{"role":"hunter","status":"ok","summary":"tick","finding_ids":[]}'`);
  const yaml = `target: { base_url: http://localhost:3999 }
harnesses: { stub: "sh ${join(dir, 'stub.sh')}" }
roles: { hunter: { harness: stub, model: m, schedule: "* * * * * *", daily_cap: 2 } }`;
  writeFileSync(join(dir, 'basset.yaml'), yaml);
  const cfg = parseConfig(yaml, join(dir, 'basset.yaml'));
  const lines: string[] = [];
  const jobs = loop(cfg, ["hunter"], (s) => { lines.push(s); });
  await Bun.sleep(4500);
  for (const j of jobs) j.stop();
  await Bun.sleep(2500);
  const runs = new Store(cfg.db).runs();
  // Ticks every second, but a run takes 1.5 s (lock) and the cap is 2.
  expect(runs.length).toBe(2);
  expect(runs.every((r) => r.status === 'ok' && r.summary === 'tick')).toBe(true);
  expect(lines[0]).toContain('hunter: "* * * * * *"');
}, 15_000);
