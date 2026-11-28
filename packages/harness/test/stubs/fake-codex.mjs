#!/usr/bin/env node
// Stub of `codex exec - --json -o <file>`. STUB_MODE: valid | prose_then_valid | invalid
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.STUB_MODE ?? 'valid';
const log = process.env.STUB_LOG;
const stdin = readFileSync(0, 'utf8');
const home = process.env.CODEX_HOME;
const config = home ? readFileSync(`${home}/config.toml`, 'utf8') : '';
if (log) appendFileSync(log, JSON.stringify({ args, stdin, config, tokenEnv: process.env.BASSET_MCP_TOKEN_0 ?? null }) + '\n');
const resumed = args[1] === 'resume';
const out = args[args.indexOf('-o') + 1];
const env = { schema_version: '1', role: process.env.STUB_ROLE ?? 'explore', job_id: process.env.STUB_JOB ?? 'J1',
  outcome: 'done', refusal: null, result: null, notes_for_humans: null };
const good = mode === 'valid' || (mode === 'prose_then_valid' && resumed);
const text = good ? `Done.\n${JSON.stringify(env)}` : 'Here you go, in prose.';
const emit = (e) => process.stdout.write(JSON.stringify(e) + '\n');
emit({ type: 'thread.started', thread_id: 'T1' });
emit({ type: 'turn.started' });
emit({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text } });
emit({ type: 'turn.completed', usage: { input_tokens: 7, cached_input_tokens: 0, output_tokens: 3 } });
writeFileSync(out, text);
