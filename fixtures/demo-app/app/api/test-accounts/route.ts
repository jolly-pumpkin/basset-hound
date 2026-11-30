// The test account generator's API (DEMO_ADMIN_USERS=1, admins only). See lib/generated.ts.
import { adminUsersOn, generate, generatedRows, publicRow } from '@/lib/generated';
import { apiUser } from '@/lib/session';

async function admin(): Promise<{ id: string } | Response> {
  if (!adminUsersOn()) return Response.json({ error: 'not found' }, { status: 404 });
  const u = await apiUser(); if (u instanceof Response) return u;
  if (u.role !== 'admin') return Response.json({ error: 'admins only' }, { status: 403 });
  return u;
}

export async function GET() {
  const u = await admin(); if (u instanceof Response) return u;
  return Response.json({ accounts: generatedRows().map(publicRow) });
}

export async function POST(req: Request) {
  const u = await admin(); if (u instanceof Response) return u;
  const b = (await req.json()) as { role?: string; note?: string; username?: string; password?: string };
  const row = generate({ role: b.role ?? 'member', note: b.note ?? '', createdBy: u.id, username: b.username, password: b.password });
  return Response.json({ ok: true, account: publicRow(row) });
}
