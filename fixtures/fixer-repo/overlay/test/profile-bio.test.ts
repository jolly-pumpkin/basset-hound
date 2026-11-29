import { expect, test } from 'bun:test';
import { signInAs } from './helpers.ts';

const route = await import('@/app/api/profile/bio/route');

test('reads an empty bio for a new member', async () => {
  signInAs('u_member');
  const r = await route.GET();
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ bio: '' });
});

test('refuses to read the bio when signed out', async () => {
  signInAs(undefined);
  expect((await route.GET()).status).toBe(401);
});
