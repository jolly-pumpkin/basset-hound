import { apiUser } from '@/lib/session';
import { store } from '@/lib/store';

export async function GET() {
  const u = await apiUser(); if (u instanceof Response) return u;
  return Response.json({ bio: store().bio.get(u.id) ?? '' });
}

// PLANTED BUG network 500: saving the bio always fails server-side.
export async function POST() {
  const u = await apiUser(); if (u instanceof Response) return u;
  return Response.json({ error: 'Internal Server Error' }, { status: 500 });
}
