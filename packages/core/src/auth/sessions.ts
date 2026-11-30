// Saved logins (design addendum 48, target.session). With reuse on, each test account logs in once
// and its Playwright storage state (live session cookies and local storage) is kept in
// target.session.dir until it stops working or is older than max_age_h. The core owns these files:
// plugins never see them, agents and sandboxes never get a path to them, and nothing about their
// contents is logged or audited (security.md, "Saved sessions").
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { TestAccount } from '@basset/plugin-api';
import { dataDir } from '../agent.ts';
import type { BassetConfig } from '../config/schema.ts';
import { ConfigError } from '../errors.ts';
import { Facts } from '../facts.ts';
import type { CoreContext } from '../jobs/types.ts';
import { notesDir } from '../scout/notes.ts';

const ACTOR = 'core:sessions';
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const LOCK_POLL_MS = 250;
const MIN_LOCK_STALE_MS = 10 * 60_000;

/** The part of a Playwright BrowserContext the store needs. */
export interface StorageStateSource { storageState(): Promise<unknown> }

type Ctx = Pick<CoreContext, 'config' | 'db' | 'log' | 'clock' | 'baseDir'>;

const baseOf = (ctx: Pick<CoreContext, 'baseDir'>) => ctx.baseDir ?? process.cwd();
const abs = (p: string, base: string) => (isAbsolute(p) ? p : resolve(base, p));

export function sessionReuse(config: BassetConfig): boolean { return config.target.session.reuse; }

/** target.session.dir, resolved against the config file's directory. */
export function sessionDir(config: BassetConfig, baseDir: string): string {
  return abs(config.target.session.dir, baseDir);
}

function safeId(accountId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(accountId) || accountId.startsWith('.')) {
    throw new ConfigError(`target.accounts id '${accountId}' cannot name a saved session file`, ['use letters, digits, ".", "_" or "-" in account ids']);
  }
  return accountId;
}

export function sessionPath(ctx: Pick<CoreContext, 'config' | 'baseDir'>, accountId: string): string {
  return join(sessionDir(ctx.config, baseOf(ctx)), `${safeId(accountId)}.json`);
}

const lockPath = (ctx: Pick<CoreContext, 'config' | 'baseDir'>, accountId: string) =>
  join(sessionDir(ctx.config, baseOf(ctx)), `${safeId(accountId)}.lock`);

const inside = (child: string, parent: string) => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

/**
 * Refuses a session dir that agents or reviewers can read: inside a harness workdir, the evidence
 * store, or the scout's notes. Only checked when reuse is on.
 */
export function assertSessionDirSafe(config: BassetConfig, baseDir: string): void {
  // The dir also holds created accounts' secrets (design addendum 49), so it is checked then too.
  if (!config.target.session.reuse && !config.target.account_creation.enabled) return;
  const dir = sessionDir(config, baseDir);
  const banned: [string, string][] = [
    [join(dataDir(config), 'work'), 'harness workdirs'],
    [notesDir(config, baseDir), 'scout.notes_dir'],
  ];
  if (config.evidence.plugin === 'evidence-local') {
    banned.push([abs(String(config.evidence.options.dir ?? './evidence'), baseDir), 'the evidence store']);
  }
  for (const [p, what] of banned) {
    if (inside(dir, abs(p, baseDir)) || inside(abs(p, baseDir), dir)) {
      throw new ConfigError(`target.session.dir ${dir} overlaps ${what} (${p}), where agents or reviewers can read saved logins`,
        ['set target.session.dir to its own directory, e.g. ./.basset/sessions']);
    }
  }
}

/** Creates the dir 0700, or refuses one that already exists and is group- or world-accessible. */
export function ensureDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    return;
  }
  const mode = statSync(dir).mode & 0o777;
  if (mode & 0o077) {
    throw new ConfigError(`target.session.dir ${dir} is accessible to other users (mode ${mode.toString(8)})`, [`run: chmod 700 ${dir}`]);
  }
}

function audit(ctx: Ctx, action: string, subject: string, detail?: Record<string, unknown>, actor = ACTOR): void {
  ctx.db.repos.audit.insert({ actor, action, subject, detail });
}

/**
 * The account's saved storage state, or null when there is none, it is older than max_age_h, or
 * its mode is not 0600 (that file is deleted: someone else may have read it).
 */
export function loadSession(ctx: Ctx, accountId: string): string | null {
  const path = sessionPath(ctx, accountId);
  let st;
  try { st = statSync(path); } catch { return null; }
  if ((st.mode & 0o777) !== FILE_MODE) {
    ctx.log.warn({ account: accountId, mode: (st.mode & 0o777).toString(8) }, 'saved session has the wrong file mode; deleted it');
    audit(ctx, 'auth.session_rejected', accountId, { account: accountId, reason: 'mode' });
    try { unlinkSync(path); } catch { /* already gone */ }
    return null;
  }
  const ageMs = ctx.clock.now().getTime() - st.mtimeMs;
  if (ageMs > ctx.config.target.session.max_age_h * 3_600_000) return null;
  return path;
}

/** Saves a logged-in context's storage state for the account (tmp file 0600, then rename). */
export async function saveSession(ctx: Ctx, accountId: string, context: StorageStateSource, actor = ACTOR): Promise<string> {
  const path = sessionPath(ctx, accountId);
  ensureDir(sessionDir(ctx.config, baseOf(ctx)));
  const state = JSON.stringify(await context.storageState());
  const tmp = `${path}.tmp`;
  try { unlinkSync(tmp); } catch { /* none */ }
  const fd = openSync(tmp, 'wx', FILE_MODE);
  try { writeSync(fd, state); } finally { closeSync(fd); }
  renameSync(tmp, path);
  audit(ctx, 'auth.session_saved', accountId, { account: accountId }, actor);
  return path;
}

/** Deletes saved sessions: one account, every account of a role, or (neither given) all. Returns the account ids cleared. */
export function clearSessions(ctx: Ctx, o: { accountId?: string; role?: string } = {}, actor = ACTOR): string[] {
  const ids = o.accountId ? [o.accountId]
    : ctx.config.target.accounts.filter((a) => !o.role || a.role === o.role).map((a) => a.id);
  const cleared: string[] = [];
  for (const id of ids) {
    const path = sessionPath(ctx, id);
    if (!existsSync(path)) continue;
    try { unlinkSync(path); cleared.push(id); } catch { /* raced */ }
  }
  if (cleared.length) audit(ctx, 'auth.session_cleared', o.accountId ?? o.role ?? '*', { accounts: cleared }, actor);
  return cleared;
}

export interface SessionStatus { account: string; role: string; saved: boolean; ageH: number | null; expiresAt: Date | null; expired: boolean }

/** Per account: whether a session is saved, its age and when it expires. Never the contents. */
export function sessionStatus(ctx: Ctx): SessionStatus[] {
  const maxMs = ctx.config.target.session.max_age_h * 3_600_000;
  const now = ctx.clock.now().getTime();
  return ctx.config.target.accounts.map((a) => {
    let st;
    try { st = statSync(sessionPath(ctx, a.id)); } catch { return { account: a.id, role: a.role, saved: false, ageH: null, expiresAt: null, expired: false }; }
    return { account: a.id, role: a.role, saved: true, ageH: (now - st.mtimeMs) / 3_600_000, expiresAt: new Date(st.mtimeMs + maxMs), expired: now - st.mtimeMs > maxMs };
  });
}

/** How long a held login lock counts as live: login_timeout_s per recipe step plus two, at least 10 minutes. */
export function lockStaleMs(ctx: Ctx, role: string): number {
  const recipe = new Facts(ctx.db).activeOne('login_recipe', role, 'login');
  let steps = 0;
  if (recipe) { try { steps = (JSON.parse(recipe.value) as { steps?: unknown[] }).steps?.length ?? 0; } catch { /* unparsable */ } }
  return Math.max(ctx.config.target.session.login_timeout_s * 1000 * (steps + 2), MIN_LOCK_STALE_MS);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs fn holding the account's login lock, so two jobs for one account never send two MFA pushes.
 * A job that finds the lock held waits for it (or for it to go stale) and then runs fn, which should
 * load() again before logging in itself.
 */
export async function withLoginLock<T>(ctx: Ctx, account: TestAccount, fn: () => Promise<T>): Promise<T> {
  const path = lockPath(ctx, account.id);
  ensureDir(sessionDir(ctx.config, baseOf(ctx)));
  const staleMs = lockStaleMs(ctx, account.role);
  for (;;) {
    try {
      closeSync(openSync(path, 'wx', FILE_MODE));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let mtime: number;
      try { mtime = statSync(path).mtimeMs; } catch { continue; }       // released meanwhile
      // Wall clock on purpose: the lock file's mtime is wall clock too.
      if (Date.now() - mtime > staleMs) {
        ctx.log.warn({ account: account.id }, 'removing a stale login lock');
        try { unlinkSync(path); } catch { /* someone else did */ }
        continue;
      }
      await sleep(LOCK_POLL_MS);
    }
  }
  try { return await fn(); } finally { try { unlinkSync(path); } catch { /* gone */ } }
}

