// `basset run <role>`: lock, cap, fill the prompt, write the browser MCP config, pipe the prompt to the
// harness on stdin, keep the last JSON line as the run summary, record it, post a webhook line.
import { spawn } from 'node:child_process';
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config, Role } from './config.ts';
import { Store } from './db.ts';
import { finishFixer, prepareFixer, type FixerJob } from './fixer.ts';

export const PROMPTS_DIR = resolve(import.meta.dir, '..', '..', '..', 'prompts');
const BIN = resolve(import.meta.dir, 'bin.ts');
export const HUNTER_MODES = ['functional', 'console', 'usability', 'visual', 'timing', 'notifications'] as const;
/** Env vars the harness never sees: the fixer agent must not hold a push token. */
const SECRET_ENV = /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GIT_ASKPASS|SSH_AUTH_SOCK)$/;

export interface Summary { role: string; status: 'ok' | 'refused' | 'blocked'; summary: string; finding_ids: number[] }
export interface RunResult { runId: string | null; status: string; summary: string; findingIds: number[] }
export interface RunOptions { mode?: string; startUrl?: string; log?: (s: string) => void; random?: () => number }

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Fills {name} placeholders: values are shell-quoted, except {args}, which is inserted as written. */
export function renderCommand(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => {
    if (!(k in vars)) throw new Error(`unknown placeholder ${m} in harness command`);
    return k === 'args' ? vars[k]! : shq(vars[k]!);
  });
}

/** Fills {{name}} placeholders in a role prompt. */
export function fillPrompt(text: string, inputs: Record<string, string>): string {
  const out = text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in inputs ? inputs[k]! : m));
  const left = out.match(/\{\{\w+\}\}/);
  if (left) throw new Error(`prompt placeholder ${left[0]} has no input`);
  return out;
}

const isSummary = (v: unknown): v is Summary => !!v && typeof v === 'object' && typeof (v as Summary).role === 'string'
  && ['ok', 'refused', 'blocked'].includes((v as Summary).status);

/**
 * The run summary is the last line that parses as {"role":..,"status":..}. Harnesses that wrap the
 * agent's text in JSON (claude --output-format json, codex --json events) are searched inside.
 */
export function extractSummary(output: string): Summary | null {
  const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let v: unknown;
    try { v = JSON.parse(lines[i]!); } catch { continue; }
    if (isSummary(v)) return { ...v, finding_ids: Array.isArray(v.finding_ids) ? v.finding_ids.map(Number) : [] };
    const strings: string[] = [];
    const walk = (x: unknown) => {
      if (typeof x === 'string') { if (x.includes('"status"')) strings.push(x); } else if (x && typeof x === 'object') Object.values(x).forEach(walk);
    };
    walk(v);
    for (const s of strings.reverse()) { const found = extractSummary(s); if (found) return found; }
  }
  return null;
}

/** A per-role lock file holding the pid; a lock left by a dead process is taken over. */
export function acquireLock(path: string): (() => void) | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, String(process.pid)); closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch {
      const pid = Number(readFileSync(path, 'utf8'));
      try { if (pid) { process.kill(pid, 0); return null; } } catch { /* dead */ }
      rmSync(path, { force: true });
    }
  }
  return null;
}

const runIdFor = (role: string) => `${role}-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`;

/** Copies the signed-in profile for one run, so roles can run at once and agents never change the original. */
function copyProfile(from: string, to: string): void {
  const skip = /(^|\/)(Singleton\w*|.*Cache|Crashpad|.*\.lock|lockfile)$/;
  if (existsSync(from)) cpSync(from, to, { recursive: true, filter: (src) => !skip.test(src) });
  else mkdirSync(to, { recursive: true });
}

function writeMcp(cfg: Config, dir: string, profile: string, evidence: string): Record<string, string> {
  const b = cfg.browser;
  const cmd = [b.mcp_command, '--user-data-dir', shq(profile), '--allowed-origins', shq(cfg.target.allowed_origins.join(';')),
    '--output-dir', shq(evidence), ...(b.headless ? ['--headless'] : []), ...(b.executable_path ? ['--executable-path', shq(b.executable_path)] : ['--browser', shq(b.channel)])].join(' ');
  const script = join(dir, 'browser-mcp.sh');
  writeFileSync(script, `#!/bin/sh\nexec ${cmd}\n`); chmodSync(script, 0o755);
  const config = join(dir, 'mcp.json');
  writeFileSync(config, JSON.stringify({ mcpServers: { browser: { command: script, args: [] } } }, null, 2));
  const opencode = join(dir, 'opencode.json');
  writeFileSync(opencode, JSON.stringify({ $schema: 'https://opencode.ai/config.json', mcp: { browser: { type: 'local', command: [script] } } }, null, 2));
  return { mcp_config: config, mcp_script: script, mcp_script_toml: JSON.stringify(script), opencode_config: opencode };
}

async function postWebhook(url: string, text: string, log: (s: string) => void): Promise<void> {
  try {
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(5000) });
  } catch (e) { log(`webhook failed: ${(e as Error).message}`); }
}

function runHarness(cmd: string, prompt: string, cwd: string, env: Record<string, string>, logPath: string, timeoutMs: number): Promise<{ code: number | null; stdout: string }> {
  return new Promise((done) => {
    const child = spawn('sh', ['-c', cmd], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const log = openSync(logPath, 'a');
    writeSync(log, `$ ${cmd}\n`);
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d; writeSync(log, d); });
    child.stderr.on('data', (d: Buffer) => writeSync(log, d));
    const timer = setTimeout(() => { writeSync(log, `\n[basset] timed out after ${timeoutMs / 60000} min\n`); try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* gone */ } }, timeoutMs);
    child.on('error', (e) => writeSync(log, `\n[basset] ${e.message}\n`));
    child.on('close', (code) => { clearTimeout(timer); closeSync(log); done({ code, stdout }); });
    child.stdin.on('error', () => undefined);
    child.stdin.end(prompt);
  });
}

export async function runRole(cfg: Config, role: Role, opts: RunOptions = {}): Promise<RunResult> {
  const log = opts.log ?? ((s: string) => process.stderr.write(`basset ${role}: ${s}\n`));
  const rand = opts.random ?? Math.random;
  const rc = cfg.roles[role];
  if (!cfg.harnesses[rc.harness]) throw new Error(`roles.${role}.harness "${rc.harness}" is not defined in harnesses`);
  for (const d of ['locks', 'runs', 'bin']) mkdirSync(join(cfg.state_dir, d), { recursive: true });

  const release = acquireLock(join(cfg.state_dir, 'locks', `${role}.lock`));
  if (!release) { log('another run holds the lock; skipping'); return { runId: null, status: 'skipped', summary: 'locked', findingIds: [] }; }
  const store = new Store(cfg.db);
  let job: FixerJob | null = null;
  let started: string | null = null;
  try {
    if (store.runsToday(role) >= rc.daily_cap) {
      log(`daily cap of ${rc.daily_cap} runs reached; skipping`);
      return { runId: null, status: 'skipped', summary: 'daily cap reached', findingIds: [] };
    }
    const runId = runIdFor(role);
    const runDir = join(cfg.state_dir, 'runs', runId);
    const evidence = join(cfg.evidence_dir, runId);
    mkdirSync(runDir, { recursive: true }); mkdirSync(evidence, { recursive: true });

    const inputs: Record<string, string> = {
      run_id: runId, base_url: cfg.target.base_url, allowed_origins: cfg.target.allowed_origins.join(', '),
      inbox_url: cfg.target.inbox_url ?? 'none (skip notification checks)', evidence_dir: evidence,
      test_recipients: cfg.target.test_recipients.join(', ') || 'none listed: send nothing to any address',
    };
    let cwd = runDir;
    if (role === 'hunter') {
      const modes = HUNTER_MODES.filter((m) => m !== 'notifications' || cfg.target.inbox_url);
      inputs.mode = opts.mode ?? modes[Math.floor(rand() * modes.length)]!;
      inputs.start_url = opts.startUrl ? new URL(opts.startUrl, cfg.target.base_url + '/').toString()
        : cfg.target.start_urls[Math.floor(rand() * cfg.target.start_urls.length)]!;
    } else if (role === 'verifier') {
      const fresh = store.list({ status: 'new', limit: 20 });
      if (!fresh.length) { log('no new findings; skipping'); return { runId: null, status: 'skipped', summary: 'no new findings', findingIds: [] }; }
      inputs.new_findings = JSON.stringify(fresh, null, 1);
      inputs.recent_findings = JSON.stringify(store.list({ limit: 60, order: 'desc' }).filter((f) => f.status !== 'new')
        .map(({ id, status, title, category, url, actual, fingerprint }) => ({ id, status, title, category, url, actual, fingerprint })), null, 1);
    } else {
      job = prepareFixer(cfg, store, runId, log);
      if (!job) return { runId: null, status: 'skipped', summary: 'no approved findings', findingIds: [] };
      cwd = job.worktree;
      Object.assign(inputs, job.inputs);
    }

    store.startRun({ id: runId, role, harness: rc.harness, model: rc.model });
    started = runId;
    log(`run ${runId} started${inputs.mode ? ` (${inputs.mode} from ${inputs.start_url})` : ''}; log ${join(runDir, 'output.log')}`);
    const prompt = fillPrompt(readFileSync(join(PROMPTS_DIR, `${role}.md`), 'utf8'), inputs);
    const { code, summary: s, logPath } = await invoke(cfg, { role, harness: rc.harness, model: rc.model, args: rc.args,
      timeoutMinutes: rc.timeout_minutes, runId, prompt, cwd });
    let status: string = s?.status ?? 'error';
    let summary = s?.summary ?? `no final JSON line (exit ${code}); see ${logPath}`;
    const findingIds = s?.finding_ids ?? [];
    if (job) ({ status, summary } = await finishFixer(cfg, store, job, { status, summary }, log));
    store.finishRun(runId, { status, summary, findingIds, exitCode: code, logPath });
    const line = `basset ${role} ${status}: ${summary}${findingIds.length ? ` [${findingIds.map((i) => `#${i}`).join(' ')}]` : ''}`;
    log(line);
    if (cfg.webhook) await postWebhook(cfg.webhook, line, log);
    return { runId, status, summary, findingIds };
  } catch (e) {
    if (started) store.finishRun(started, { status: 'error', summary: (e as Error).message });
    if (job && store.get(job.findingId)?.status === 'fixing') store.setStatus(job.findingId, 'approved', { actor: 'runner', reason: `run failed: ${(e as Error).message}` });
    throw e;
  } finally {
    store.close();
    release();
  }
}

export interface Invocation { role: string; harness: string; model: string; args: string; timeoutMinutes: number; runId: string; prompt: string; cwd?: string }

/** One harness run: a fresh profile copy, the MCP config, the basset shim on PATH, the prompt on stdin. */
export async function invoke(cfg: Config, inv: Invocation): Promise<{ code: number | null; summary: Summary | null; logPath: string }> {
  const template = cfg.harnesses[inv.harness];
  if (!template) throw new Error(`harness "${inv.harness}" is not defined in harnesses`);
  const runDir = join(cfg.state_dir, 'runs', inv.runId);
  const evidence = join(cfg.evidence_dir, inv.runId);
  for (const d of [runDir, evidence, join(cfg.state_dir, 'bin')]) mkdirSync(d, { recursive: true });
  const profile = join(runDir, 'profile');
  copyProfile(cfg.browser.profile, profile);
  const promptFile = join(runDir, 'prompt.md');
  writeFileSync(promptFile, inv.prompt);
  const shim = join(cfg.state_dir, 'bin', 'basset');
  writeFileSync(shim, `#!/bin/sh\nexec ${shq(process.execPath)} ${shq(BIN)} "$@"\n`); chmodSync(shim, 0o755);
  const cwd = inv.cwd ?? runDir;
  const cmd = renderCommand(template, {
    model: inv.model, args: inv.args, role: inv.role, run_id: inv.runId, cwd, prompt_file: promptFile, evidence_dir: evidence,
    ...writeMcp(cfg, runDir, profile, evidence),
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !SECRET_ENV.test(k))) as Record<string, string>;
  Object.assign(env, { BASSET_CONFIG: cfg.path ?? '', BASSET_DB: cfg.db, BASSET_ROLE: inv.role, BASSET_RUN_ID: inv.runId, PATH: `${join(cfg.state_dir, 'bin')}:${env.PATH ?? ''}` });
  const logPath = join(runDir, 'output.log');
  try {
    const { code, stdout } = await runHarness(cmd, inv.prompt, cwd, env, logPath, inv.timeoutMinutes * 60_000);
    return { code, summary: extractSummary(stdout), logPath };
  } finally {
  }
}

const SMOKE = `This is a smoke test of your tools. Do these three things, then stop:
1. Run \`basset finding list -n 1\` in your shell.
2. Open {{base_url}} with the browser tool and read the page title.
3. End your reply with exactly one line of JSON and nothing after it:
{"role":"smoke","status":"ok","summary":"title: <the page title>; basset: <worked or the error>","finding_ids":[]}
If a tool is missing or fails, use "status":"blocked" and say which in the summary.`;

/** `basset smoke <harness>`: one short run checking the shell, the agent CLI, the browser MCP and the summary line. */
export async function smoke(cfg: Config, harness: string, model: string, args = ''): Promise<RunResult> {
  const runId = runIdFor('smoke');
  const store = new Store(cfg.db);
  try {
    store.startRun({ id: runId, role: 'smoke', harness, model });
    const { code, summary, logPath } = await invoke(cfg, { role: 'smoke', harness, model, args, timeoutMinutes: 10, runId,
      prompt: fillPrompt(SMOKE, { base_url: cfg.target.base_url }) });
    const status = summary?.status ?? 'error';
    const text = summary?.summary ?? `no final JSON line (exit ${code}); see ${logPath}`;
    store.finishRun(runId, { status, summary: text, exitCode: code, logPath });
    return { runId, status, summary: text, findingIds: [] };
  } finally { store.close(); }
}
