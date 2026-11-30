// Created accounts' credentials (design addendum 49; security.md, "Created test accounts"). Whether
// Basset generated them or a capture step read them from the page, they are secrets the agent never
// sees: one 0600 file per account in <target.session.dir>/accounts/ (dir 0700), next to the saved
// sessions and under the same directory checks. Nothing about them goes into the DB, facts, logs or audit.
import { closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreContext } from '../jobs/types.ts';
import { assertSessionDirSafe, ensureDir, sessionDir, sessionPath } from '../auth/sessions.ts';
import { addRuntimeSecret } from '../log.ts';

export interface AccountSecret {
  username: string;
  password: string;
  email?: string;
  phone?: string;
  login_url?: string;
}

type Ctx = Pick<CoreContext, 'config' | 'baseDir'>;
const baseOf = (ctx: Pick<CoreContext, 'baseDir'>) => ctx.baseDir ?? process.cwd();

export function accountsDir(ctx: Ctx): string {
  return join(sessionDir(ctx.config, baseOf(ctx)), 'accounts');
}

export function accountSecretPath(ctx: Ctx, id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`'${id}' cannot name an account secret file`);
  return join(accountsDir(ctx), `${id}.json`);
}

/** Writes the account's credentials (tmp file 0600, then rename). */
export function writeAccountSecret(ctx: Ctx, id: string, s: AccountSecret): void {
  assertSessionDirSafe(ctx.config, baseOf(ctx));
  ensureDir(sessionDir(ctx.config, baseOf(ctx)));
  ensureDir(accountsDir(ctx));
  const path = accountSecretPath(ctx, id);
  const tmp = `${path}.tmp`;
  try { unlinkSync(tmp); } catch { /* none */ }
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeSync(fd, JSON.stringify(s)); } finally { closeSync(fd); }
  renameSync(tmp, path);
}

/** The account's credentials, or null when there is no file or its mode is not 0600 (then it is deleted). */
export function readAccountSecret(ctx: Ctx, id: string): AccountSecret | null {
  const path = accountSecretPath(ctx, id);
  let st;
  try { st = statSync(path); } catch { return null; }
  if ((st.mode & 0o777) !== 0o600) {
    try { unlinkSync(path); } catch { /* gone */ }
    return null;
  }
  const s = JSON.parse(readFileSync(path, 'utf8')) as AccountSecret;
  for (const v of [s.password, s.username, s.email, s.phone]) addRuntimeSecret(v);
  return s;
}

/** Deletes the account's credentials and any saved login session for it. */
export function deleteAccountSecret(ctx: Ctx, id: string): void {
  for (const p of [accountSecretPath(ctx, id), sessionPath(ctx, id)]) {
    try { unlinkSync(p); } catch { /* none */ }
  }
}
