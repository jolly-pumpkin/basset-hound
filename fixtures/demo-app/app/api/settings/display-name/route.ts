import { apiUser } from '@/lib/session';
import { store } from '@/lib/store';

export async function GET() {
  const u = await apiUser(); if (u instanceof Response) return u;
  return Response.json({ displayName: store().displayName.get(u.id) ?? u.firstName });
}

// PLANTED BUG contradiction: answers "saved" but writes to a copy, so the value reverts on reload.
export async function POST(req: Request) {
  const u = await apiUser(); if (u instanceof Response) return u;
  const { displayName } = (await req.json()) as { displayName: string };
  const copy = new Map(store().displayName);
  copy.set(u.id, displayName);
  return Response.json({ ok: true, displayName });
}
