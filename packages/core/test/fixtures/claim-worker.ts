// Subprocess for the concurrency test: claims up to N jobs, completes each, prints ids as JSON.
// Usage: <runtime> claim-worker.ts <db> <worker-id> <max-claims> [hold | <worker-count>]
// With `hold`, claims one job and then blocks forever (the test SIGKILLs it).
// With a worker count, writes <db>.ready.<worker-id> and waits until that many workers are ready, so
// every worker begins claiming at the same moment however slowly processes start; it then claims
// until no queued job is left.
import { existsSync, writeFileSync } from 'node:fs';
import { Db } from '../../src/db/index.ts';
import { Queue } from '../../src/queue.ts';

const [dbPath, worker, maxArg, mode] = process.argv.slice(2);
const db = new Db(dbPath!);
const queue = new Queue(db);

if (mode === 'hold') {
  const job = queue.claim(worker!, ['echo']);
  process.stdout.write(JSON.stringify({ claimed: job?.id ?? null }) + '\n');
  setInterval(() => {}, 1 << 30);
} else {
  const workers = mode ? Number(mode) : 1;
  writeFileSync(`${dbPath}.ready.${worker}`, '');
  const ready = () => Array.from({ length: workers }, (_, i) => `${dbPath}.ready.w${i}`).every((f) => existsSync(f));
  while (workers > 1 && !ready()) await new Promise((r) => setTimeout(r, 5));
  const max = Number(maxArg);
  const ids: string[] = [];
  const queued = () => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued' AND kind = 'echo'")?.n ?? 0;
  while (ids.length < max) {
    const job = queue.claim(worker!, ['echo']);
    if (!job) { if (queued() === 0) break; continue; }
    if (!queue.complete(job.id, worker!)) throw new Error(`lost lease on ${job.id}`);
    ids.push(job.id);
  }
  db.close();
  process.stdout.write(JSON.stringify(ids));
}
