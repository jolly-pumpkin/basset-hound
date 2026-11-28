#!/usr/bin/env node
// Stub of `claude -p --output-format stream-json`. Behavior from STUB_MODE:
//   valid | prose_then_valid | invalid | hang | spend | crash
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.STUB_MODE ?? 'valid';
const log = process.env.STUB_LOG;
const stdin = readFileSync(0, 'utf8');
if (log) appendFileSync(log, JSON.stringify({ args, stdin, cwd: process.cwd(), pid: process.pid }) + '\n');
const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
const resumed = args.includes('--resume');
const env = { schema_version: '1', role: process.env.STUB_ROLE ?? 'explore', job_id: process.env.STUB_JOB ?? 'J1',
  outcome: 'done', refusal: null, result: null, notes_for_humans: null };
const emit = (e) => process.stdout.write(JSON.stringify(e) + '\n');
emit({ type: 'system', subtype: 'init', session_id: 'S1', schema_keys: Object.keys(schema.properties ?? {}) });
if (mode === 'hang') {
  process.on('SIGTERM', () => { /* ignore: base must SIGKILL */ });
  setInterval(() => {}, 1000);
} else if (mode === 'crash') {
  process.stderr.write('boom\n');
  process.exit(3);
} else if (mode === 'spend') {
  emit({ type: 'result', subtype: 'success', session_id: 'S1', total_cost_usd: 99, result: 'x' });
  setInterval(() => {}, 1000);
} else {
  const good = mode === 'valid' || (mode === 'prose_then_valid' && resumed);
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: good ? JSON.stringify(env) : 'Sure! Here is prose.' }] } });
  emit({ type: 'result', subtype: 'success', session_id: 'S1', total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 },
    permission_denials: mode === 'invalid' ? [{ tool_name: 'Bash' }] : [],
    result: good ? JSON.stringify(env) : 'Sure! Here is prose.',
    ...(good ? { structured_output: env } : {}) });
}
