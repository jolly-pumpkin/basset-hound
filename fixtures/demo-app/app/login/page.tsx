export default async function Login({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  return (
    <>
      <h1>Sign in</h1>
      {error ? <p className="error" role="alert">Wrong email or password.</p> : null}
      <form method="post" action="/api/login">
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" autoComplete="username" required />
        <label htmlFor="password">Password</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required />
        <p><button type="submit">Sign in</button></p>
      </form>
      <p><a href="/forgot-password">Forgot your password?</a></p>
    </>
  );
}
