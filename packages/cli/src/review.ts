// basset map review: walk routes not yet reviewed, proposed denylist entries and candidate tasks.
import { createInterface } from 'node:readline/promises';
import type { CoreContext, RouteStatus } from '@basset/core';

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
  opts: { all?: boolean; actor: string }): Promise<{ routes: number; activated: number; rejected: number }> {
  const out = { routes: 0, activated: 0, rejected: 0 };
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
  return out;
}
