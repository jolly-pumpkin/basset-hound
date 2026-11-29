import { expect, test } from 'bun:test';
import { signInAs } from './helpers.ts';

const route = await import('@/app/api/settings/display-name/route');

test('the display name defaults to the first name', async () => {
  signInAs('u_member');
  expect(await (await route.GET()).json()).toEqual({ displayName: 'Morgan' });
});
