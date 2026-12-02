// "Check your phone": polls itself (meta refresh) until the push is approved, then signs in.
import { SESSION_COOKIE } from '@/lib/session';
import { mfa, newSession, PENDING_COOKIE } from '@/lib/mfa';

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="1">
<title>Check your phone</title></head><body><h1>Check your phone</h1>
<p>We sent a sign-in request to your phone. Approve it to continue.</p></body></html>`;

export async function GET(req: Request) {
  const id = /(?:^|;\s*)demo_mfa_pending=([^;]+)/.exec(req.headers.get('cookie') ?? '')?.[1];
  const p = id ? mfa().pending.get(id) : undefined;
  if (!id || !p) return Response.redirect(new URL('/login', req.url), 303);
  if (!p.approved) return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  mfa().pending.delete(id);
  const res = new Response(null, { status: 303, headers: { Location: '/' } });
  res.headers.append('Set-Cookie', `${SESSION_COOKIE}=${newSession(p.userId)}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`);
  res.headers.append('Set-Cookie', `${PENDING_COOKIE}=; Path=/; Max-Age=0`);
  return res;
}
