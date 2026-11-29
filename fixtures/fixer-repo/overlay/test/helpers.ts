// Test helpers: route handlers read the session cookie through next/headers, which only works
// inside a Next.js request. Tests replace it with a cookie jar for a chosen test user.
import { mock } from 'bun:test';
import { SESSION_COOKIE } from '@/lib/session';
import { resetStore } from '@/lib/store';

let signedIn: string | undefined = 'u_member';

mock.module('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === SESSION_COOKIE && signedIn ? { name, value: signedIn } : undefined) }),
}));

/** Signs a test user in (or out, with undefined) and clears the in-memory store. */
export function signInAs(userId: string | undefined): void {
  signedIn = userId;
  resetStore();
}

export function jsonRequest(url: string, body: unknown): Request {
  return new Request(`http://localhost${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
