// Fake push MFA (off by default): with DEMO_MFA_PUSH=1, or turned on through the test-only
// /api/test/mfa endpoint, a correct password leads to a "Check your phone" page that finishes
// signing in only after POST /api/mfa/approve. Sessions are then server-side tokens, so a test can
// revoke them (GET /logout, or DELETE /api/test/mfa) while the browser still holds the cookie.
import { randomUUID } from 'node:crypto';

export const PENDING_COOKIE = 'demo_mfa_pending';

interface MfaState {
  on: boolean;
  pending: Map<string, { userId: string; approved: boolean }>;
  sessions: Map<string, string>;          // token -> user id
  logins: number;                         // correct passwords seen
  approvalRequests: number;               // pushes "sent"
  approvals: number;
}

const g = globalThis as unknown as { __demoMfa?: MfaState };

export function mfa(): MfaState {
  g.__demoMfa ??= { on: false, pending: new Map(), sessions: new Map(), logins: 0, approvalRequests: 0, approvals: 0 };
  return g.__demoMfa;
}

export const testEndpoints = () => process.env.DEMO_TEST_ENDPOINTS === '1';
export const mfaOn = () => process.env.DEMO_MFA_PUSH === '1' || mfa().on;

export function startPush(userId: string): string {
  const s = mfa();
  const id = randomUUID();
  s.logins += 1;
  s.approvalRequests += 1;
  s.pending.set(id, { userId, approved: false });
  return id;
}

/** Approves every pending push (a person tapping "Approve"). Returns how many. */
export function approveAll(): number {
  const s = mfa();
  let n = 0;
  for (const p of s.pending.values()) if (!p.approved) { p.approved = true; n++; }
  s.approvals += n;
  return n;
}

export function newSession(userId: string): string {
  const token = `s_${randomUUID()}`;
  mfa().sessions.set(token, userId);
  return token;
}

export function resetMfa(on: boolean): void {
  g.__demoMfa = { on, pending: new Map(), sessions: new Map(), logins: 0, approvalRequests: 0, approvals: 0 };
}
