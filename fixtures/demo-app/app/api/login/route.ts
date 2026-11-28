import { SESSION_COOKIE } from '@/lib/session';
import { findUser } from '@/lib/users';

export async function POST(req: Request) {
  const form = await req.formData();
  const user = findUser(String(form.get('email') ?? ''), String(form.get('password') ?? ''));
  if (!user) return Response.redirect(new URL('/login?error=1', req.url), 303);
  const res = new Response(null, { status: 303, headers: { Location: '/' } });
  res.headers.append('Set-Cookie', `${SESSION_COOKIE}=${user.id}; Path=/; HttpOnly; SameSite=Lax`);
  return res;
}
