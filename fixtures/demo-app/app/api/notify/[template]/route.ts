import { sendDataExport, sendLoginAlert, sendNewsletter, sendProductUpdate, sendWelcome } from '@/lib/notify';
import { apiUser } from '@/lib/session';

const SENDERS = {
  welcome: sendWelcome,
  'login-alert': sendLoginAlert,
  newsletter: sendNewsletter,
  'product-update': sendProductUpdate,
  'data-export': sendDataExport,
} as const;

export async function POST(_req: Request, { params }: { params: Promise<{ template: string }> }) {
  const u = await apiUser(); if (u instanceof Response) return u;
  const { template } = await params;
  const send = SENDERS[template as keyof typeof SENDERS];
  if (!send) return Response.json({ error: 'unknown template' }, { status: 404 });
  const msg = await send(u);
  return Response.json({ ok: true, id: msg.id });
}
