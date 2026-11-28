import { apiUser } from '@/lib/session';
import { store } from '@/lib/store';

const DEFAULT = { street: '1 Test Street', city: 'Springfield' };

export async function GET() {
  const u = await apiUser(); if (u instanceof Response) return u;
  return Response.json(store().address.get(u.id) ?? DEFAULT);
}

// PLANTED BUG two_tabs: replaces the whole address with whatever the client sends. There is no
// version or ETag, so a stale tab's save wins without any warning.
export async function POST(req: Request) {
  const u = await apiUser(); if (u instanceof Response) return u;
  const { street, city } = (await req.json()) as { street: string; city: string };
  store().address.set(u.id, { street: String(street), city: String(city) });
  return Response.json({ ok: true });
}
