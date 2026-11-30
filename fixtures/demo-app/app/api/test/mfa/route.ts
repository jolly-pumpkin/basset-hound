// Test-only (DEMO_TEST_ENDPOINTS=1): fake push MFA switch, counters, and server-side revocation.
import { mfa, mfaOn, resetMfa, testEndpoints } from '@/lib/mfa';

export async function GET() {
  if (!testEndpoints()) return new Response('Not Found', { status: 404 });
  const s = mfa();
  return Response.json({ on: mfaOn(), logins: s.logins, approvalRequests: s.approvalRequests, approvals: s.approvals,
    pending: [...s.pending.values()].filter((p) => !p.approved).length, sessions: s.sessions.size });
}

/** Body {"on": true|false}: turns the fake push on or off and resets the counters and sessions. */
export async function POST(req: Request) {
  if (!testEndpoints()) return new Response('Not Found', { status: 404 });
  const { on } = (await req.json()) as { on?: boolean };
  resetMfa(Boolean(on));
  return Response.json({ on: mfaOn() });
}

/** Revokes every server-side session (the browser's cookies stop working). */
export async function DELETE() {
  if (!testEndpoints()) return new Response('Not Found', { status: 404 });
  const n = mfa().sessions.size;
  mfa().sessions.clear();
  return Response.json({ revoked: n });
}
