#!/usr/bin/env node
// Stub of `gemini -p '' --output-format json` with the input on stdin, printing the JSON object the
// installed Gemini CLI 0.71.1 writes ({session_id, response, stats}). STUB_MODE: valid | prose_then_valid | invalid
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.STUB_MODE ?? 'valid';
const stdin = readFileSync(0, 'utf8');
const home = process.env.GEMINI_CLI_HOME;
const settings = home ? readFileSync(`${home}/.gemini/settings.json`, 'utf8') : '';
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ args, stdin, settings, cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(GEMINI|BASSET)/.test(k))) }) + '\n');
const resumed = args.includes('--resume');
const env = { schema_version: '1', role: process.env.STUB_ROLE ?? 'explore', job_id: process.env.STUB_JOB ?? 'J1',
  outcome: 'done', refusal: null, result: null, notes_for_humans: null };
const good = mode === 'valid' || (mode === 'prose_then_valid' && resumed);
process.stdout.write(JSON.stringify({ session_id: 'g-1', response: good ? `Done.\n${JSON.stringify(env)}` : 'Here you go, in prose.',
  stats: { models: { 'gemini-x': { tokens: { input: 7, candidates: 3, total: 10 } } }, tools: { byName: { board_candidates: { decisions: { reject: 1 } } } } } }, null, 2) + '\n');
