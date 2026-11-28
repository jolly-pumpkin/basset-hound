import { SESSION_COOKIE } from '@/lib/session';

export async function GET() {
  return new Response(null, { status: 302, headers: {
    Location: '/login', 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0` } });
}
