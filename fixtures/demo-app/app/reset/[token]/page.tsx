import { store } from '@/lib/store';

export default async function Reset({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const valid = store().resetTokens.has(token);
  return (
    <>
      <h1>Choose a new password</h1>
      {valid ? (
        <form>
          <label htmlFor="pw">New password</label>
          <input id="pw" type="password" autoComplete="new-password" />
          <p><button type="button">Save password</button></p>
        </form>
      ) : <p>This reset link has expired. <a href="/forgot-password">Request a new one</a>.</p>}
    </>
  );
}
