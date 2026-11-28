import { currentUser } from '@/lib/session';

export default async function Home() {
  const user = await currentUser();
  return (
    <>
      <h1>Welcome{user ? `, ${user.firstName}` : ''}</h1>
      {user ? (
        <p>Signed in as {user.email}. <a href="/logout">Sign out</a></p>
      ) : (
        <p><a href="/login">Sign in</a> to manage your team.</p>
      )}
      <ul>
        <li><a href="/settings">Your settings</a></li>
        <li><a href="/team">Invite a teammate</a></li>
        <li><a href="/billing">Billing</a></li>
      </ul>
    </>
  );
}
