#!/usr/bin/env node
// Stub of `opencode run --format json [-s session] "<message>"`, emitting the event shapes the
// installed opencode 1.19.6 writes. STUB_MODE: valid | prose_then_valid | invalid | spend
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.STUB_MODE ?? 'valid';
const config = process.env.OPENCODE_CONFIG ? readFileSync(process.env.OPENCODE_CONFIG, 'utf8') : '';
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ args, config, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(OPENCODE|XDG|BASSET)/.test(k))) }) + '\n');
const resumed = args.includes('-s');
const env = { schema_version: '1', role: process.env.STUB_ROLE ?? 'explore', job_id: process.env.STUB_JOB ?? 'J1',
  outcome: 'done', refusal: null, result: null, notes_for_humans: null };
const good = mode === 'valid' || mode === 'spend' || (mode === 'prose_then_valid' && resumed);
const emit = (e) => process.stdout.write(JSON.stringify({ timestamp: Date.now(), sessionID: 'ses_1', ...e }) + '\n');
emit({ type: 'step_start', part: { type: 'step-start' } });
emit({ type: 'tool_use', part: { type: 'tool', tool: 'basset_repo_repro', state: { status: 'error', error: 'permission denied' } } });
emit({ type: 'text', part: { type: 'text', text: good ? `Done.\n${JSON.stringify(env)}` : 'Here you go, in prose.' } });
emit({ type: 'step_finish', part: { type: 'step-finish', cost: mode === 'spend' ? 9 : 0.01, tokens: { input: 7, output: 3, reasoning: 0 } } });
