import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { acquireLock, extractSummary, fillPrompt, renderCommand, runRole } from '../src/runner.ts';

describe('runner pieces', () => {
  test('renderCommand quotes values but not args', () => {
    expect(renderCommand('x -m {model} {args} --f {prompt_file}', { model: "it's", args: '--a "b c"', prompt_file: '/p q' }))
      .toBe(`x -m 'it'\\''s' --a "b c" --f '/p q'`);
    expect(() => renderCommand('{nope}', {})).toThrow(/unknown placeholder/);
  });

  test('fillPrompt fills and refuses leftovers', () => {
    expect(fillPrompt('a {{x}} {{ raw }}', { x: '1' })).toBe('a 1 {{ raw }}');
    expect(() => fillPrompt('{{y}}', {})).toThrow(/no input/);
  });

  test('extractSummary finds the last JSON line, also inside harness JSON', () => {
    const line = '{"role":"hunter","status":"ok","summary":"s","finding_ids":[1,2]}';
    expect(extractSummary(`noise\n${line}\n`)?.finding_ids).toEqual([1, 2]);
    const claude = JSON.stringify({ type: 'result', result: `I looked around.\n\n${line}` });
    expect(extractSummary(claude)?.summary).toBe('s');
    const codex = [JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `done\n${line.replace('"ok"', '"blocked"')}` } }),
      JSON.stringify({ type: 'turn.completed', usage: {} })].join('\n');
    expect(extractSummary(codex)?.status).toBe('blocked');
    expect(extractSummary('{"role":"x","status":"weird"}')).toBeNull();
  });

  test('lock: held by a live pid, taken over from a dead one', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'basset-lock-')), 'x.lock');
    const release = acquireLock(p)!;
    expect(acquireLock(p)).toBeNull();
    release();
    writeFileSync(p, '999999999');
    expect(acquireLock(p)).not.toBeNull();
  });
});

/** A config whose harness is a shell stub; the stub sees the prompt on stdin and the agent CLI on PATH. */
function stubConfig(stub: string, extra = '') {
  const dir = mkdtempSync(join(tmpdir(), 'basset-run-'));
  writeFileSync(join(dir, 'stub.sh'), stub);
  const yaml = `
target: { base_url: http://localhost:3999, start_urls: [/a], inbox_url: http://localhost:8025 }
webhook: http://127.0.0.1:1/unreachable
harnesses: { stub: "sh ${join(dir, 'stub.sh')} {model} {prompt_file} {args}" }
roles:
  hunter: { harness: stub, model: m1, daily_cap: 2 }
  verifier: { harness: stub, model: m2 }
${extra}`;
  writeFileSync(join(dir, 'basset.yaml'), yaml);
  return { dir, cfg: parseConfig(yaml, join(dir, 'basset.yaml')) };
}

describe('runRole with a stub harness', () => {
  const quiet = { log: () => undefined };

  test('hunter: prompt on stdin, agent CLI on PATH, summary stored, cap enforced', async () => {
    const { dir, cfg } = stubConfig(`
cat > "$(dirname "$0")/stdin.txt"
echo "role=$BASSET_ROLE token=\${GH_TOKEN:-none}" > "$(dirname "$0")/env.txt"
pwd > "$(dirname "$0")/cwd.txt"
basset finding add '{"title":"Broken","severity":"low","category":"visual","url":"http://localhost:3999/a","steps":["open"],"actual":"bad"}' > /dev/null
printf '%s\n' '{"type":"result","result":"done\\n{\\"role\\":\\"hunter\\",\\"status\\":\\"ok\\",\\"summary\\":\\"filed one\\",\\"finding_ids\\":[1]}"}'
`);
    process.env.GH_TOKEN = 'secret';
    const r = await runRole(cfg, 'hunter', { ...quiet, mode: 'visual' });
    delete process.env.GH_TOKEN;
    expect(r).toMatchObject({ status: 'ok', summary: 'filed one', findingIds: [1] });
    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).toContain('Mode for this run: **visual**');
    expect(stdin).toContain('http://localhost:3999/a');
    expect(stdin).not.toMatch(/\{\{\w+\}\}/);
    expect(readFileSync(join(dir, 'env.txt'), 'utf8').trim()).toBe('role=hunter token=none');
    expect(existsSync(join(cfg.state_dir, 'runs', r.runId!, 'mcp.json'))).toBe(false);
    expect(readFileSync(join(dir, 'cwd.txt'), 'utf8').trim()).toBe(join(cfg.evidence_dir, r.runId!));
    const store = new Store(cfg.db);
    expect(store.get(1)!.run_id).toBe(r.runId);
    expect(store.runs()[0]).toMatchObject({ role: 'hunter', status: 'ok', model: 'm1' });
    store.close();
    await runRole(cfg, 'hunter', quiet);
    expect((await runRole(cfg, 'hunter', quiet)).summary).toBe('daily cap reached');
  });

  test('no final JSON line is an error run; verifier skips with nothing new', async () => {
    const { cfg } = stubConfig('cat > /dev/null; echo "I forgot the summary"; exit 3');
    expect((await runRole(cfg, 'verifier', quiet)).summary).toBe('no new findings');
    const r = await runRole(cfg, 'hunter', quiet);
    expect(r.status).toBe('error');
    expect(r.summary).toContain('exit 3');
  });
});
