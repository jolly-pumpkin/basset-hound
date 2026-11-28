import { requireUser } from '@/lib/session';

// PLANTED BUG back_refresh (with app/api/support): a plain form POST whose response is the
// confirmation page itself (no redirect after POST), so reloading it files the request again.
export default async function Support() {
  await requireUser();
  return (
    <>
      <h1>Contact support</h1>
      <form method="post" action="/api/support">
        <label htmlFor="subject">Subject</label>
        <input id="subject" name="subject" required />
        <p><button type="submit">Send request</button></p>
      </form>
    </>
  );
}
