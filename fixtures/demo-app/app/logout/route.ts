import { SESSION_COOKIE } from '@/lib/session';
import { mfa } from '@/lib/mfa';

export async function GET(req: Request) {
  // Fake push MFA mode: end the session server-side too.
  const token = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(req.headers.get('cookie') ?? '')?.[1];
  if (token) mfa().sessions.delete(token);
  return new Response(null, { status: 302, headers: {
    Location: '/login', 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0` } });
}
