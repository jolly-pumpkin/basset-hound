// Subprocess for the concurrency test: claims up to N jobs, completes each, prints ids as JSON.
// Usage: <runtime> claim-worker.ts <db> <worker-id> <max-claims> [hold]
// With `hold`, claims one job and then blocks forever (the test SIGKILLs it).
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
  const max = Number(maxArg);
  const ids: string[] = [];
  let misses = 0;
  while (ids.length < max && misses < 50) {
    const job = queue.claim(worker!, ['echo']);
    if (!job) { misses++; continue; }
    misses = 0;
    if (!queue.complete(job.id, worker!)) throw new Error(`lost lease on ${job.id}`);
    ids.push(job.id);
  }
  db.close();
  process.stdout.write(JSON.stringify(ids));
}
