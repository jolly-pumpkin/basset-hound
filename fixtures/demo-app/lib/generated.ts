// Test account generator (off by default; DEMO_ADMIN_USERS=1): a model of an app whose admins
// create test accounts in the app's own UI (design addendum 49's fixture). An admin opens
// /servicing/admin, opens the "Test account generator" modal (role + free-text note, optionally a
// username and password), and the new row reads "Generating…" until the account is populated
// 5-15 s later (DEMO_ADMIN_USERS_DELAY_MS overrides the delay). Generated accounts sign in through
// the normal login form; Deactivate signs them out for good. Fixture credentials only.
import { randomBytes, randomInt } from 'node:crypto';

export interface GeneratedAccount {
  id: string; role: 'member' | 'admin'; note: string; createdBy: string; createdAt: number; readyAt: number;
  username: string | null; password: string | null;
  /** Values the admin typed (credentials chosen by the caller), applied when the row is populated. */
  requested: { username: string | null; password: string | null };
  deactivated: boolean;
}

interface GenState {
  rows: GeneratedAccount[]; seq: number;
  /** Test-only overrides (POST /api/test/generator with DEMO_TEST_ENDPOINTS=1). */
  delayMs: number | null; reloadOnly: boolean | null;
}
const g = globalThis as unknown as { __demoGenerated?: GenState };

export const adminUsersOn = () => process.env.DEMO_ADMIN_USERS === '1';
/** Only updates when the page is reloaded (no client polling). */
export const reloadOnly = () => state().reloadOnly ?? process.env.DEMO_ADMIN_RELOAD_ONLY === '1';

function state(): GenState {
  g.__demoGenerated ??= { rows: [], seq: 0, delayMs: null, reloadOnly: null };
  return g.__demoGenerated;
}

/** Test-only: set the populate delay and the reload-only variant, or (null) go back to the env defaults. */
export function configureGenerator(o: { delay_ms?: number | null; reload_only?: boolean | null }): void {
  const s = state();
  if (o.delay_ms !== undefined) s.delayMs = o.delay_ms;
  if (o.reload_only !== undefined) s.reloadOnly = o.reload_only;
}

export function resetGenerator(): void { delete g.__demoGenerated; }

function delayMs(): number {
  const o = state().delayMs;
  if (o !== null) return o;
  const fixed = process.env.DEMO_ADMIN_USERS_DELAY_MS;
  if (fixed !== undefined && fixed !== '') return Number(fixed);
  return randomInt(5_000, 15_001);
}

/** Fills a row once its time has come (lazily, so it works without timers or a client). */
function settle(r: GeneratedAccount): GeneratedAccount {
  if (r.username === null && Date.now() >= r.readyAt) {
    r.username = r.requested.username || `gen-${randomBytes(3).toString('hex')}@generated.test`;
    r.password = r.requested.password || `Gen-${randomBytes(6).toString('base64url')}9!`;
  }
  return r;
}

export function generatedRows(): GeneratedAccount[] {
  return state().rows.map(settle);
}

export function generate(o: { role: string; note: string; createdBy: string; username?: string | null; password?: string | null }): GeneratedAccount {
  const s = state();
  s.seq += 1;
  const now = Date.now();
  const row: GeneratedAccount = {
    id: `g_${s.seq.toString().padStart(4, '0')}`, role: o.role === 'admin' ? 'admin' : 'member', note: o.note, createdBy: o.createdBy,
    createdAt: now, readyAt: now + delayMs(), username: null, password: null,
    requested: { username: o.username || null, password: o.password || null }, deactivated: false,
  };
  s.rows.push(row);
  return row;
}

export function deactivate(id: string): boolean {
  const r = state().rows.find((x) => x.id === id);
  if (!r) return false;
  r.deactivated = true;
  return true;
}

/** Ready, active generated accounts, for login and sessions. */
export function activeGenerated(): GeneratedAccount[] {
  if (!adminUsersOn()) return [];
  return generatedRows().filter((r) => r.username && !r.deactivated);
}

/** What the table shows (the password only to the client component, masked until Show). */
export function publicRow(r: GeneratedAccount) {
  return { id: r.id, role: r.role, note: r.note, username: r.username, password: r.password,
    status: r.deactivated ? 'deactivated' : r.username ? 'ready' : 'generating' };
}
export type PublicRow = ReturnType<typeof publicRow>;
