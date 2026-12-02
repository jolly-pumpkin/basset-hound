import { expect, test } from 'bun:test';
import { Store } from '../src/db.ts';
import { review } from '../src/review.ts';

function seeded() {
  const s = new Store(':memory:');
  const add = (title: string) => s.add({ title, severity: 'low', category: 'visual', url: 'http://x/a', steps: ['open'], actual: 'bad' }).id;
  const [a, b, c, d] = [add('A'), add('B'), add('C'), add('D')];
  for (const id of [a, b, c]) s.setStatus(id!, 'confirmed', { actor: 'verifier', reason: 'replayed' });
  s.setStatus(d!, 'duplicate', { actor: 'verifier', reason: 'same as A', duplicateOf: a });
  return { s, ids: [a!, b!, c!, d!] };
}

test('review approves, rejects with a required reason, skips and quits', async () => {
  const { s, ids } = seeded();
  const answers = ['a', '', 'x', 'r', '', 'not a bug', 'q'];
  const printed: string[] = [];
  const r = await review(s, { out: (l) => printed.push(l), ask: async () => answers.shift() ?? 'q' }, (id) => `finding ${id}`);
  expect(r).toEqual({ approved: 1, rejected: 1, skipped: 0 });
  expect(s.get(ids[0]!)!.status).toBe('approved');
  expect(s.get(ids[1]!)!).toMatchObject({ status: 'rejected', reason: 'not a bug' });
  expect(s.get(ids[2]!)!.status).toBe('confirmed');
  expect(printed.join('\n')).toContain('answer a, r, s or q');
  expect(s.verdicts(ids[1]!).at(-1)!.actor).toBe('human');
});
