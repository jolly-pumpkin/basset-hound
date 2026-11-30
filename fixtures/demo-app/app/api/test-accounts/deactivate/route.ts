import { adminUsersOn, deactivate } from '@/lib/generated';
import { apiUser } from '@/lib/session';

export async function POST(req: Request) {
  if (!adminUsersOn()) return Response.json({ error: 'not found' }, { status: 404 });
  const u = await apiUser(); if (u instanceof Response) return u;
  if (u.role !== 'admin') return Response.json({ error: 'admins only' }, { status: 403 });
  const { id } = (await req.json()) as { id?: string };
  return deactivate(String(id ?? '')) ? Response.json({ ok: true }) : Response.json({ error: 'no such account' }, { status: 404 });
}
