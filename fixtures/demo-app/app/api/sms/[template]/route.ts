import { sendLoginCodeSms, sendVerificationSms } from '@/lib/notify';
import { apiUser } from '@/lib/session';

export async function POST(_req: Request, { params }: { params: Promise<{ template: string }> }) {
  const u = await apiUser(); if (u instanceof Response) return u;
  if (!u.phone) return Response.json({ error: 'No phone number on this account' }, { status: 400 });
  const { template } = await params;
  const send = template === 'verify' ? sendVerificationSms : template === 'login-code' ? sendLoginCodeSms : null;
  if (!send) return Response.json({ error: 'unknown template' }, { status: 404 });
  const msg = await send(u);
  return Response.json({ ok: true, id: msg.id });
}
