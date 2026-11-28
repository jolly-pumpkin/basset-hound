import { apiUser } from '@/lib/session';
import { store } from '@/lib/store';

export async function GET() {
  const u = await apiUser(); if (u instanceof Response) return u;
  return Response.json({ timezone: store().timezone.get(u.id) ?? 'UTC' });
}

// The server is correct; the planted bug is in the client (app/settings/timezone/form.tsx).
export async function POST(req: Request) {
  const u = await apiUser(); if (u instanceof Response) return u;
  const { timezone } = (await req.json()) as { timezone: string };
  store().timezone.set(u.id, timezone);
  return Response.json({ ok: true, timezone });
}
