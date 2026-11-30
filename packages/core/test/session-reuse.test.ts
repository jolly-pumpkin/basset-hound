// target.session (design addendum 48): config defaults, the login timeout, and the saved-session
// store (file modes, expiry, refused directories, the per-account login lock, invalidation). No browser.
import { chmodSync, existsSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSessionDirSafe, authRef, clearSessions, ConfigError, createContext, Facts, FrozenClock, loadSession, parseConfig,
  saveSession, sessionPath, sessionStatus, syncLogin, withLoginLock, type CoreContext,
} from '../src/index.ts';
import { minimalRaw, silentLog, testConfig, testEnv, tmpDir } from './helpers.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const T0 = '2026-11-30T12:00:00Z';
const state = (n = 1) => ({ storageState: async () => ({ cookies: [{ name: 'sid', value: `v${n}` }], origins: [] }) });

function ctxWith(session: Record<string, unknown> = {}, target: Record<string, unknown> = {}): CoreContext & { dir: string; clock: FrozenClock } {
  const { dir, cleanup } = tmpDir();
  const raw = minimalRaw();
  const config = parseConfig({ ...raw, db: join(dir, 'basset.db'),
    target: { ...raw.target, ...target, session: { reuse: true, ...session } } }, testEnv).config;
  const clock = new FrozenClock(T0);
  const ctx = createContext(config, { log: silentLog(), clock, baseDir: dir });
  cleanups.push(() => { ctx.db.close(); cleanup(); });
  return { ...ctx, clock, dir };
}

const mode = (p: string) => statSync(p).mode & 0o777;
const audits = (ctx: CoreContext, action: string) => ctx.db.repos.audit.list({ limit: 200 }).filter((a) => a.action === action);

describe('target.session config', () => {
  it('is off by default, waits 15 s, and an existing config parses unchanged', () => {
    const c = testConfig();
    expect(c.target.session).toEqual({ reuse: false, dir: './.basset/sessions', max_age_h: 24, login_timeout_s: 15 });
    const raw = minimalRaw();
    const explicit = { reuse: false, dir: './.basset/sessions', max_age_h: 24, login_timeout_s: 15 };
    expect(parseConfig(raw, testEnv).config).toEqual(parseConfig({ ...raw, target: { ...raw.target, session: explicit } }, testEnv).config);
    expect(authRef(parseConfig(raw, testEnv).config).options.timeout_ms).toBe(15_000);   // the plugins' own default
    expect(() => parseConfig({ ...raw, target: { ...raw.target, session: { reuse: true, nope: 1 } } }, testEnv)).toThrow(ConfigError);
  });

  it('authRef passes login_timeout_s as timeout_ms; a user-set timeout_ms wins; other plugins are left alone', () => {
    const raw = minimalRaw();
    const form = parseConfig({ ...raw, target: { ...raw.target, session: { login_timeout_s: 120 } } }, testEnv).config;
    expect(authRef(form)).toEqual({ plugin: 'auth-form-login', options: { login_path: '/login', timeout_ms: 120_000 } });
    const recipe = parseConfig({ ...raw, target: { ...raw.target, auth: null } }, testEnv).config;
    expect(authRef(recipe)).toEqual({ plugin: 'auth-recipe', options: { timeout_ms: 15_000 } });
    const own = parseConfig({ ...raw, target: { ...raw.target, session: { login_timeout_s: 120 },
      auth: { plugin: 'auth-form-login', options: { timeout_ms: 5000 } } } }, testEnv).config;
    expect(authRef(own).options.timeout_ms).toBe(5000);
    const other = parseConfig({ ...raw, target: { ...raw.target, auth: { plugin: 'my-sso', options: { a: 1 } } } }, testEnv).config;
    expect(authRef(other)).toEqual({ plugin: 'my-sso', options: { a: 1 } });
  });
});

describe('saved sessions', () => {
  it('save writes 0600 in a 0700 dir and audits the account id only', async () => {
    const ctx = ctxWith();
    const p = await saveSession(ctx, 'member', state());
    expect(p).toBe(join(ctx.dir, '.basset', 'sessions', 'member.json'));
    expect(mode(p)).toBe(0o600);
    expect(mode(join(ctx.dir, '.basset', 'sessions'))).toBe(0o700);
    expect(existsSync(`${p}.tmp`)).toBe(false);
    expect(loadSession(ctx, 'member')).toBe(p);
    const a = audits(ctx, 'auth.session_saved');
    expect(a).toHaveLength(1);
    expect(a[0]!.detail).not.toContain('v1');
  });

  it('refuses an existing dir that others can read', async () => {
    const ctx = ctxWith();
    const d = join(ctx.dir, '.basset', 'sessions');
    mkdirSync(d, { recursive: true });
    chmodSync(d, 0o755);
    await expect(saveSession(ctx, 'member', state())).rejects.toThrow(/chmod 700/);
  });

  it('load rejects and deletes a 0644 file, and ignores one older than max_age_h', async () => {
    const ctx = ctxWith({ max_age_h: 24 });
    const p = await saveSession(ctx, 'member', state());
    chmodSync(p, 0o644);
    expect(loadSession(ctx, 'member')).toBeNull();
    expect(existsSync(p)).toBe(false);
    expect(audits(ctx, 'auth.session_rejected')).toHaveLength(1);

    await saveSession(ctx, 'member', state());
    const t = new Date(T0).getTime() / 1000;
    utimesSync(p, t, t);
    expect(loadSession(ctx, 'member')).toBe(p);
    ctx.clock.advance(23 * 3_600_000);
    expect(loadSession(ctx, 'member')).toBe(p);
    ctx.clock.advance(2 * 3_600_000);
    expect(loadSession(ctx, 'member')).toBeNull();
    expect(sessionStatus(ctx)[0]).toMatchObject({ account: 'member', saved: true, expired: true });
  });

  it('clear by account or role deletes the files and audits', async () => {
    const ctx = ctxWith({}, { accounts: [
      { id: 'm1', role: 'member', username: '${T_USER}', password: '${T_PASS}' },
      { id: 'm2', role: 'member', username: '${T_USER}', password: '${T_PASS}' },
      { id: 'a1', role: 'admin', username: '${T_USER}', password: '${T_PASS}' }] });
    for (const id of ['m1', 'm2', 'a1']) await saveSession(ctx, id, state());
    expect(clearSessions(ctx, { role: 'member' })).toEqual(['m1', 'm2']);
    expect(existsSync(sessionPath(ctx, 'a1'))).toBe(true);
    expect(clearSessions(ctx, { accountId: 'a1' })).toEqual(['a1']);
    expect(audits(ctx, 'auth.session_cleared')).toHaveLength(2);
  });

  it('refuses a dir inside scout.notes_dir, a harness workdir or the evidence store (only with reuse on)', () => {
    const { dir, cleanup } = tmpDir();
    cleanups.push(cleanup);
    const cfg = (session: Record<string, unknown>) => {
      const raw = minimalRaw();
      return parseConfig({ ...raw, db: join(dir, 'basset.db'), target: { ...raw.target, session } }, testEnv).config;
    };
    expect(() => assertSessionDirSafe(cfg({ reuse: true, dir: './.basset/notes/s' }), dir)).toThrow(/scout.notes_dir/);
    expect(() => assertSessionDirSafe(cfg({ reuse: true, dir: join(dir, 'work', 'fix-1') }), dir)).toThrow(/harness workdirs/);
    expect(() => assertSessionDirSafe(cfg({ reuse: true, dir: './evidence/sessions' }), dir)).toThrow(/evidence store/);
    expect(() => assertSessionDirSafe(cfg({ reuse: false, dir: './.basset/notes/s' }), dir)).not.toThrow();
    expect(() => assertSessionDirSafe(cfg({ reuse: true }), dir)).not.toThrow();
  });

  it('two concurrent logins for one account make one login() call; the second loads the first one\'s state', async () => {
    const ctx = ctxWith();
    const account = ctx.config.target.accounts[0]!;
    let logins = 0;
    const job = async () => {
      if (loadSession(ctx, account.id)) return 'reused';
      return withLoginLock(ctx, account, async () => {
        if (loadSession(ctx, account.id)) return 'reused';
        logins++;
        await new Promise((r) => setTimeout(r, 400));     // a person approving the push
        await saveSession(ctx, account.id, state());
        return 'logged in';
      });
    };
    const results = await Promise.all([job(), job()]);
    expect(logins).toBe(1);
    expect(results.sort()).toEqual(['logged in', 'reused']);
    expect(existsSync(join(ctx.dir, '.basset', 'sessions', 'member.lock'))).toBe(false);
  });

  it('a stale lock is taken over', async () => {
    const ctx = ctxWith({ login_timeout_s: 1 });
    const account = ctx.config.target.accounts[0]!;
    await saveSession(ctx, account.id, state());
    const lock = join(ctx.dir, '.basset', 'sessions', 'member.lock');
    writeFileSync(lock, '');
    const old = Date.now() / 1000 - 11 * 60;
    utimesSync(lock, old, old);
    expect(await withLoginLock(ctx, account, async () => 'ran')).toBe('ran');
  });

  it('activating a new login recipe for a role clears that role\'s sessions', async () => {
    const ctx = ctxWith({}, { auth: null });
    const facts = new Facts(ctx.db);
    const activate = (kind: 'login_recipe' | 'logged_in_check', key: string, value: unknown) => {
      const f = facts.propose({ kind, accountRole: 'member', key, value, note: key });
      facts.recordVerification(f.id, true, 'test');
      facts.activate(f.id, 'job:test');
    };
    activate('login_recipe', 'login', { method: 'form', steps: [{ action: 'goto', selector: null, value: '/login' }] });
    activate('logged_in_check', 'logged_in', { selector: '#me', session_note: null });
    syncLogin(ctx);
    await saveSession(ctx, 'member', state());
    syncLogin(ctx);                                   // nothing changed: the session stays
    expect(existsSync(sessionPath(ctx, 'member'))).toBe(true);
    activate('login_recipe', 'login', { method: 'form', steps: [{ action: 'goto', selector: null, value: '/sso' }] });
    syncLogin(ctx);
    expect(existsSync(sessionPath(ctx, 'member'))).toBe(false);
  });
});
