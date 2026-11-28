import { randomBytes } from 'node:crypto';
import { sendPasswordReset } from '@/lib/notify';
import { store } from '@/lib/store';
import { USERS } from '@/lib/users';

export async function POST(req: Request) {
  const { email } = (await req.json()) as { email: string };
  const user = USERS.find((u) => u.email === email);
  if (user) {
    const token = randomBytes(12).toString('hex');
    store().resetTokens.set(token, user.id);
    await sendPasswordReset(user, token);
  }
  // Same answer either way, so the form does not reveal which emails have accounts.
  return Response.json({ ok: true });
}
