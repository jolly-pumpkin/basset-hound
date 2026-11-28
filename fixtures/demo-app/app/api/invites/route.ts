import { sendTeamInvite } from '@/lib/notify';
import { apiUser } from '@/lib/session';
import { nextId, store } from '@/lib/store';

export async function GET() {
  const u = await apiUser(); if (u instanceof Response) return u;
  return Response.json({ invites: store().invites });
}

// PLANTED BUG double_submit (with the client): no idempotency key, no duplicate check.
export async function POST(req: Request) {
  const u = await apiUser(); if (u instanceof Response) return u;
  const { email } = (await req.json()) as { email: string };
  if (!email || !email.includes('@')) return Response.json({ error: 'Enter an email address' }, { status: 400 });
  const invite = { id: nextId('inv'), email, invitedBy: u.id, at: new Date().toISOString() };
  store().invites.push(invite);
  await sendTeamInvite(u, email);
  return Response.json({ ok: true, invite });
}
