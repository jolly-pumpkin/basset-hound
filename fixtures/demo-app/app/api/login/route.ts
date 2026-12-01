import { SESSION_COOKIE } from '@/lib/session';
import { findUser } from '@/lib/users';
import { mfaOn, PENDING_COOKIE, startPush } from '@/lib/mfa';

export async function POST(req: Request) {
  const form = await req.formData();
  const user = findUser(String(form.get('email') ?? ''), String(form.get('password') ?? ''));
  if (!user) return Response.redirect(new URL('/login?error=1', req.url), 303);
  if (mfaOn()) {
    const res = new Response(null, { status: 303, headers: { Location: '/login/mfa' } });
    res.headers.append('Set-Cookie', `${PENDING_COOKIE}=${startPush(user.id)}; Path=/; HttpOnly; SameSite=Lax`);
    return res;
  }
  const res = new Response(null, { status: 303, headers: { Location: '/' } });
  res.headers.append('Set-Cookie', `${SESSION_COOKIE}=${user.id}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`);
  return res;
}
