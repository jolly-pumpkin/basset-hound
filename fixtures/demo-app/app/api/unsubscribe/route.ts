import { apiUser } from '@/lib/session';
import { store } from '@/lib/store';

export async function POST(req: Request) {
  const u = await apiUser(); if (u instanceof Response) return u;
  const { subscribed } = (await req.json()) as { subscribed: boolean };
  if (subscribed) store().unsubscribed.delete(u.id); else store().unsubscribed.add(u.id);
  return Response.json({ ok: true, subscribed });
}
