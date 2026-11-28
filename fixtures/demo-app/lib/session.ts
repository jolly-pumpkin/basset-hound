import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { userById, type DemoUser } from './users';

export const SESSION_COOKIE = 'demo_session';

export async function currentUser(): Promise<DemoUser | undefined> {
  const jar = await cookies();
  return userById(jar.get(SESSION_COOKIE)?.value);
}

/** For pages: redirect to /login when signed out. */
export async function requireUser(): Promise<DemoUser> {
  const u = await currentUser();
  if (!u) redirect('/login');
  return u;
}

/** For route handlers: a 401 response when signed out. */
export async function apiUser(): Promise<DemoUser | Response> {
  const u = await currentUser();
  return u ?? Response.json({ error: 'not signed in' }, { status: 401 });
}
