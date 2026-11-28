import { sendReceipt } from '@/lib/notify';
import { apiUser } from '@/lib/session';

// Sandbox purchase: no payment is taken. The receipt bug lives in lib/notify.ts.
export async function POST() {
  const u = await apiUser(); if (u instanceof Response) return u;
  await sendReceipt(u, 'Extra storage (50 GB)', '$4.00');
  return Response.json({ ok: true });
}
