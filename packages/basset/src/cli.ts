// The basset CLI. `finding ...` is the only API the agents see; the rest is for humans and the scheduler.
import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { dbPath } from './config.ts';
import { STATUSES, Store, type Finding, type Status } from './db.ts';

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
  finding.command('add [json]').description('Add a finding from JSON (argument or stdin); prints {"id":N,"duplicate":bool}')
    .action((json?: string) => {
      const input = JSON.parse(json && json !== '-' ? json : readFileSync(0, 'utf8'));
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
