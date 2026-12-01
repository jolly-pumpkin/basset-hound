// The basset CLI. `finding ...` is the only API the agents see; the rest is for humans and the scheduler.
import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { loop } from './loop.ts';
import { formatStats, review, stats } from './review.ts';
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

  const finding = p.command('finding').description('Add, list, show and change findings (the agents\' API)');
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
  p.command('run <role>').description('Run one agent loop once: hunter, verifier or fixer')
    .option('--mode <mode>', `hunter only: ${HUNTER_MODES.join(', ')} (default: random)`)
    .option('--start-url <url>', 'hunter only: where to start (default: random from target.start_urls)')
    .action(async (role: Role, o: { mode?: string; startUrl?: string }) => {
      if (!ROLES.includes(role)) throw new Error(`role must be one of ${ROLES.join(', ')}`);
      const r = await runRole(loadConfig(cfg()), role, o);
      out(JSON.stringify(r));
      if (r.status === 'error') process.exitCode = 1;
    });
  p.command('smoke <harness>').description('One short run checking a harness: shell, agent CLI, browser MCP, summary line')
    .option('-m, --model <model>', 'model (default: the model of the first role using this harness)')
    .option('--args <args>', 'extra harness args (default: that role\'s args)')
    .action(async (harness: string, o: { model?: string; args?: string }) => {
      const c = loadConfig(cfg());
      const role = ROLES.find((r) => c.roles[r].harness === harness);
      const model = o.model ?? (role ? c.roles[role].model : undefined);
      if (!model) throw new Error(`no role uses harness "${harness}"; pass --model`);
      const r = await smoke(c, harness, model, o.args ?? (role ? c.roles[role].args : ''));
      out(JSON.stringify(r));
      if (r.status !== 'ok') process.exitCode = 1;
    });
  p.command('loop [roles...]').description('Run the roles on their schedules until stopped (instead of cron)')
    .action((roles: Role[]) => {
      for (const r of roles) if (!ROLES.includes(r)) throw new Error(`role must be one of ${ROLES.join(', ')}`);
      loop(loadConfig(cfg()), roles.length ? roles : undefined);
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
  p.command('stats').description('Precision, duplicate rate, and counts by status').option('--json', 'JSON output')
    .action((o: { json?: boolean }) => {
      const store = openStore(cfg());
      try { const s = stats(store); out(o.json ? JSON.stringify(s) : formatStats(s)); } finally { store.close(); }
    });
  p.command('login').description('Open the browser profile visibly so you can sign in once')
    .option('--url <url>', 'page to open (default: target.base_url)')
    .action(async (o: { url?: string }) => { await (await import('./login.ts')).login(loadConfig(cfg()), o); });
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
