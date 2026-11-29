#!/usr/bin/env node
// Stub interactive CLI for the interactive adapter's tests: reads lines typed into its tmux pane,
// and writes the envelope to the sentinel file each line names. STUB_MODE=repair writes an invalid
// object first; STUB_MODE=silent never answers.
import { writeFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const mode = process.env.STUB_MODE ?? 'valid';
let n = 0;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  n++;
  if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ line, cwd: process.cwd(), env: process.env.STUB_ENV_PROBE ?? null }) + '\n');
  const m = /to the file (\S+?)\.?$/.exec(line.trim());
  if (!m || mode === 'silent') return;
  const env = { schema_version: '1', role: process.env.STUB_ROLE ?? 'explore', job_id: process.env.STUB_JOB, outcome: 'done', refusal: null,
    result: { page_name: 'Home', tasks: [], risky_controls: [], looks_real_data: false }, notes_for_humans: null };
  writeFileSync(m[1], JSON.stringify(mode === 'repair' && n === 1 ? { nope: true } : env));
});
