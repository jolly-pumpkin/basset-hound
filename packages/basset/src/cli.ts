// The basset CLI. For people: start, stop, status, run, review. For the agents: finding (their only API).
import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { review } from './review.ts';
import { runScheduler, startScheduler, stopScheduler } from './scheduler.ts';
import { formatStatus, status } from './status.ts';
import { dbPath, loadConfig, ROLES, type Role } from './config.ts';
import { STATUSES, Store, type Finding, type Status } from './db.ts';
import { HUNTER_MODES, runRole, smoke } from './runner.ts';

const out = (s: string): void => { process.stdout.write(s + '\n'); };
const actor = () => process.env.BASSET_ROLE || 'human';
const openStore = (config?: string) => new Store(dbPath(config));

export function describe(f: Finding, store?: Store): string {
  const lines = [
    `#${f.id} [${f.status}] ${f.severity} ${f.category}${f.mode ? ` (${f.mode})` : ''}: ${f.title}`,
    `  url: ${f.url}`, ...f.steps.map((s, i) => `  ${i + 1}. ${s}`),
    ...(f.expected ? [`  expected: ${f.expected}`] : []), `  actual: ${f.actual}`,
    ...f.evidence.map((e) => `  evidence: ${e}`),
    ...(f.duplicate_of ? [`  duplicate of #${f.duplicate_of}`] : []), ...(f.pr_url ? [`  pr: ${f.pr_url}`] : []),
  ];
  for (const v of store?.verdicts(f.id) ?? []) lines.push(`  ${v.created_at} ${v.actor}: ${v.from_status} -> ${v.to_status}${v.reason ? ` (${v.reason})` : ''}`);
  return lines.join('\n');
}

function parseId(s: string): number {
  const n = Number(s.replace(/^#/, ''));
  if (!Number.isInteger(n) || n <= 0) throw new Error(`not a finding id: ${s}`);
  return n;
}

export function program(): Command {
  const p = new Command('basset').description('Three agent loops (hunter, verifier, fixer) sharing one SQLite file')
    .option('-c, --config <path>', 'basset.yaml (default: $BASSET_CONFIG or ./basset.yaml)');
  const cfg = () => p.opts<{ config?: string }>().config;

  const roleList = (roles: string[]) => {
    for (const r of roles) if (!ROLES.includes(r as Role)) throw new Error(`role must be one of ${ROLES.join(', ')}`);
    return roles as Role[];
  };
  p.command('start [roles...]').description('Start the scheduler in the background: each role runs on its schedule')
    .option('--foreground', 'stay in the foreground (for launchd, systemd or a container)')
    .action(async (roles: string[], o: { foreground?: boolean }) => {
      const c = loadConfig(cfg());
      if (o.foreground) return runScheduler(c, roles.length ? roleList(roles) : undefined);
      out(`scheduler started (pid ${await startScheduler(c, roleList(roles))}); log ${c.state_dir}/scheduler.log`);
    });
  p.command('stop').description('Stop the scheduler; runs in progress finish unless --now')
    .option('--now', 'also stop runs in progress')
    .action((o: { now?: boolean }) => {
      const r = stopScheduler(loadConfig(cfg()), o.now);
      out(r.scheduler ? `scheduler stopped (pid ${r.scheduler})` : 'the scheduler was not running');
      for (const [role, pid] of Object.entries(r.runs)) out(`stopped the ${role} run (pid ${pid})`);
    });
  p.command('status').description('Scheduler, what each role is doing and did last, findings by status').option('--json', 'JSON output')
    .action((o: { json?: boolean }) => {
      const c = loadConfig(cfg());
      const store = new Store(c.db);
      try { const st = status(c, store); out(o.json ? JSON.stringify(st) : formatStatus(st)); } finally { store.close(); }
    });
  p.command('run <role>').description('Run one loop once, now: hunter, verifier or fixer; or smoke, to check a harness')
    .option('--mode <mode>', `hunter: ${HUNTER_MODES.join(', ')} (default: random)`)
    .option('--start-url <url>', 'hunter: where to start (default: random from target.start_urls)')
    .option('--harness <name>', 'smoke: the harness to check (default: the hunter\'s)')
    .action(async (role: string, o: { mode?: string; startUrl?: string; harness?: string }) => {
      const c = loadConfig(cfg());
      let r;
      if (role === 'smoke') {
        const harness = o.harness ?? c.roles.hunter.harness;
        const user = ROLES.find((x) => c.roles[x].harness === harness);
        if (!user) throw new Error(`no role uses harness "${harness}"`);
        r = await smoke(c, harness, c.roles[user].model, c.roles[user].args);
      } else r = await runRole(c, roleList([role])[0]!, o);
      out(JSON.stringify(r));
      if (r.status === 'error' || (role === 'smoke' && r.status !== 'ok')) process.exitCode = 1;
    });
  p.command('review').description('Approve or reject confirmed findings, one at a time')
    .action(async () => {
      const store = openStore(cfg());
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const s = await review(store, { out, ask: (q) => rl.question(q).catch(() => 'q') }, (id) => describe(store.get(id)!, store));
        out(`\napproved ${s.approved}, rejected ${s.rejected}, skipped ${s.skipped}`);
      } finally { rl.close(); store.close(); }
    });
  const finding = p.command('finding').description('The agents\' API: add, list, show and change findings');
  finding.command('add [json]').description('Add a finding from JSON (argument, --file or stdin); prints {"id":N,"duplicate":bool}')
    .option('-f, --file <path>', 'read the JSON from a file')
    .action((json: string | undefined, o: { file?: string }) => {
      const input = JSON.parse(o.file ? readFileSync(o.file, 'utf8') : json && json !== '-' ? json : readFileSync(0, 'utf8'));
      const store = openStore(cfg());
      try { out(JSON.stringify(store.add(input, process.env.BASSET_RUN_ID ?? null))); } finally { store.close(); }
    });
  finding.command('list').description('List findings, oldest first')
    .option('-s, --status <status>', `one of ${STATUSES.join(', ')}`).option('-n, --limit <n>', 'at most n', '200')
    .option('--recent', 'newest first').option('--json', 'JSON output')
    .action((o: { status?: Status; limit: string; recent?: boolean; json?: boolean }) => {
      const store = openStore(cfg());
      try {
        const rows = store.list({ status: o.status, limit: Number(o.limit), order: o.recent ? 'desc' : 'asc' });
        if (o.json) return out(JSON.stringify(rows));
        for (const f of rows) out(`#${f.id}\t${f.status}\t${f.severity}\t${f.category}\t${f.title}\t${f.url}`);
        if (!rows.length) out('no findings');
      } finally { store.close(); }
    });
  finding.command('show <id>').description('Show one finding and its status history').option('--json', 'JSON output')
    .action((id: string, o: { json?: boolean }) => {
      const store = openStore(cfg());
      try {
        const f = store.get(parseId(id));
        if (!f) throw new Error(`no finding ${id}`);
        out(o.json ? JSON.stringify({ ...f, verdicts: store.verdicts(f.id) }) : describe(f, store));
      } finally { store.close(); }
    });
  finding.command('set-status <id> <status>').description('Change a finding\'s status')
    .option('-r, --reason <text>', 'why (required for duplicate, rejected, refused)')
    .option('--of <id>', 'for duplicate: the original finding').option('--force', 'humans only: skip the transition check')
    .action((id: string, status: Status, o: { reason?: string; of?: string; force?: boolean }) => {
      const store = openStore(cfg());
      try {
        const f = store.setStatus(parseId(id), status, { actor: actor(), reason: o.reason, duplicateOf: o.of ? parseId(o.of) : undefined, force: o.force });
        out(JSON.stringify({ id: f.id, status: f.status }));
      } finally { store.close(); }
    });
  return p;
}

export async function main(argv: string[]): Promise<void> {
  try {
    await program().parseAsync(argv);
  } catch (e) {
    process.stderr.write(`basset: ${(e as Error).message}\n`);
    process.exitCode = 1;
  }
}
