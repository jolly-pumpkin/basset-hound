// basset map review: walk routes not yet reviewed, proposed denylist entries and candidate tasks.
import { createInterface } from 'node:readline/promises';
import { describeFact, Facts, syncLogin, writeNotes, type CoreContext, type RouteStatus } from '@basset/core';

export interface ReviewIo { out(s: string): void; err(s: string): void }

export function terminalPrompt(io: ReviewIo): (q: string) => Promise<string> {
  let rl: ReturnType<typeof createInterface> | null = null;
  return async (q) => {
    rl ??= createInterface({ input: process.stdin, output: process.stderr });
    io.err('');
    const a = await rl.question(q).catch(() => 'q');
    return a.trim();
  };
}

const ROUTE_CHOICES: Record<string, RouteStatus | 'skip' | 'quit'> = {
  a: 'active', p: 'pinned', x: 'excluded', g: 'gone', s: 'skip', '': 'skip', q: 'quit',
};

export async function reviewMap(ctx: CoreContext, ask: (q: string) => Promise<string>, io: ReviewIo,
  opts: { all?: boolean; actor: string }): Promise<{ routes: number; activated: number; rejected: number; facts: Awaited<ReturnType<typeof reviewFacts>> | null }> {
  const out = { routes: 0, activated: 0, rejected: 0, facts: null as Awaited<ReturnType<typeof reviewFacts>> | null };
  const routes = ctx.db.repos.routes.list().filter((r) => opts.all || !r.reviewed_at);
  io.err(`${routes.length} route(s) to review. For each: [a]ctive [p]inned e[x]cluded [g]one [s]kip [q]uit; then edit tasks.`);
  for (const r of routes) {
    const tasks = JSON.parse(r.tasks) as string[];
    io.err(`\n${r.path_template}  (${r.status}, from ${r.source})${r.title ? `  "${r.title}"` : ''}`);
    tasks.forEach((t, i) => io.err(`  task ${i + 1}: ${t}`));
    const choice = ROUTE_CHOICES[(await ask('status? ')).toLowerCase()] ?? 'skip';
    if (choice === 'quit') return out;
    if (choice === 'skip') continue;
    let kept = tasks;
    if (tasks.length) {
      const drop = await ask('drop task numbers (comma-separated, blank keeps all)? ');
      const gone = new Set(drop.split(',').map((x) => Number(x.trim())).filter((n) => n > 0));
      kept = tasks.filter((_t, i) => !gone.has(i + 1));
    }
    const extra = await ask('add a task (blank for none)? ');
    if (extra) kept = [...kept, extra];
    ctx.db.repos.routes.review(r.id, { status: choice, tasks: kept });
    ctx.db.repos.audit.insert({ actor: opts.actor, action: 'map.review.route', subject: r.path_template, detail: { status: choice, tasks: kept } });
    out.routes++;
  }
  const proposed = ctx.db.repos.denylist.list({ status: 'proposed' });
  io.err(`\n${proposed.length} proposed denylist entr${proposed.length === 1 ? 'y' : 'ies'}. For each: [y] deny it  [n] reject  [s]kip  [q]uit.`);
  for (const d of proposed) {
    io.err(`\n${d.kind} ${d.pattern}  (proposed by ${d.source})`);
    const a = (await ask('deny? ')).toLowerCase();
    if (a === 'q') break;
    if (a === 'y') { ctx.db.repos.denylist.setStatus(d.id, 'active'); out.activated++; }
    else if (a === 'n') { ctx.db.repos.denylist.setStatus(d.id, 'rejected'); out.rejected++; } else continue;
    ctx.db.repos.audit.insert({ actor: opts.actor, action: 'map.review.denylist', subject: d.pattern, detail: { kind: d.kind, status: a === 'y' ? 'active' : 'rejected' } });
  }
  // The scout's facts and notes, in the same review (technical design, "Human review").
  out.facts = await reviewFacts(ctx, ask, io, { actor: opts.actor });
  return out;
}

/**
 * The scout's facts and notes (technical design, "Human review"): approving activates a proposed
 * fact; the reviewer can edit or reject any fact. Active facts not yet reviewed can be kept (marked
 * reviewed), edited or rejected. Capability facts come from code and are only listed.
 */
export async function reviewFacts(ctx: CoreContext, ask: (q: string) => Promise<string>, io: ReviewIo,
  opts: { actor: string; role?: string }): Promise<{ approved: number; rejected: number; edited: number; kept: number }> {
  const out = { approved: 0, rejected: 0, edited: 0, kept: 0 };
  const facts = new Facts(ctx.db, ctx.secrets ?? []);
  const all = facts.list().filter((f) => f.kind !== 'capability' && (!opts.role || f.account_role === opts.role || f.account_role === null));
  const caps = facts.list({ status: 'active', kind: 'capability' });
  if (caps.length) io.err(`\nCapability probe: ${caps.map((c) => `${c.key} ${JSON.parse(c.value).ok ? 'ok' : 'FAILED'}`).join(', ')}`);
  const todo = all.filter((f) => f.status === 'proposed' || (f.status === 'active' && !f.reviewed_at));
  io.err(`\n${todo.length} scout fact(s) to review. Proposed: [a]pprove [r]eject [e]dit [s]kip [q]uit. Active: [k]eep [r]eject [e]dit [s]kip [q]uit.`);
  for (const f of todo) {
    io.err(`\n${f.status.toUpperCase()} ${f.kind} (${f.account_role ?? 'all roles'}) ${f.key}\n  ${describeFact(f)}\n  ${f.verify_detail ?? 'not verified yet'}`);
    if (f.kind === 'retire_recipe' && f.status === 'proposed') {
      io.err('  WARNING: this recipe deactivates or deletes users. Approving it lets Basset replay it on accounts it created\n'
        + '  (only ids in provisioned_accounts, only when the row shows the account\'s label or username), including clicks on denylisted controls.');
    }
    const a = (await ask(f.status === 'proposed' ? 'approve? ' : 'keep? ')).toLowerCase();
    if (a === 'q') break;
    if (a === 'r') {
      const reason = (await ask('reason? ')) || 'rejected in review';
      facts.reject(f.id, opts.actor, reason); out.rejected++;
    } else if (a === 'e') {
      const value = await ask(`new value as JSON (blank keeps ${f.value})? `);
      const note = await ask('new note (blank keeps it)? ');
      try {
        facts.edit(f.id, opts.actor, { ...(value ? { value: JSON.parse(value) as unknown } : {}), ...(note ? { note } : {}) });
        if (f.status === 'proposed' && (await ask('approve the edited fact? ')).toLowerCase() === 'y') { facts.activate(f.id, opts.actor, opts.actor); out.approved++; }
        out.edited++;
      } catch (e) { io.err(`  not saved: ${(e as Error).message}`); }
    } else if (a === 'a' && f.status === 'proposed') {
      facts.activate(f.id, opts.actor, opts.actor); out.approved++;
    } else if (a === 'k' && f.status === 'active') {
      facts.edit(f.id, opts.actor, {}); out.kept++;
    }
  }
  if (!all.length && !caps.length) return out;
  syncLogin(ctx);
  try { writeNotes(ctx.db, ctx.config, ctx.baseDir ?? process.cwd(), ctx.secrets ?? []); } catch (e) { io.err(`notes not written: ${(e as Error).message}`); }
  return out;
}
