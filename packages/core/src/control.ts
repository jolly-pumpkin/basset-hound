// Operator controls stored in settings: kill switch, pauses, daemon lock, last tick.
import { hostname } from 'node:os';
import { iso } from './clock.ts';
import type { Db } from './db/index.ts';

export const KEYS = {
  killSwitch: 'kill_switch',
  paused: 'paused',
  daemonLock: 'daemon_lock',
  lastTick: 'last_tick',
  lastSlot: (kind: string) => `clock_last_slot:${kind}`,
} as const;

export const LOCK_STALE_MS = 5 * 60_000;

export interface PauseState {
  all: boolean; kinds: string[]; modes: string[];
  /** Account roles whose crawlers are paused: the scout could not re-learn their login. */
  account_roles?: string[];
  /** Set when guard paused all work for the daily spend cap: the local day it did so (YYYY-MM-DD). */
  spend_day?: string | null;
}
export interface KillState { at: string; by: string }
export interface DaemonLock { pid: number; host: string; started_at: string; heartbeat_at: string; owner: string }

export class Controls {
  readonly #db: Db;
  constructor(db: Db) { this.#db = db; }

  kill(by: string): void {
    this.#db.repos.settings.set(KEYS.killSwitch, { at: iso(), by } satisfies KillState);
    this.#db.repos.audit.insert({ actor: by, action: 'settings.kill' });
  }

  killState(): KillState | null { return this.#db.repos.settings.get<KillState>(KEYS.killSwitch); }

  pauseState(): PauseState {
    return this.#db.repos.settings.get<PauseState>(KEYS.paused) ?? { all: false, kinds: [], modes: [] };
  }

  /** target: undefined = everything; a job kind; or a crawler mode. */
  pause(target: { kind?: string; mode?: string } | undefined, by: string): PauseState {
    const s = this.pauseState();
    // A person's pause-all is theirs: guard will not lift it as a spend pause.
    if (!target || (!target.kind && !target.mode)) { s.all = true; s.spend_day = null; }
    if (target?.kind && !s.kinds.includes(target.kind)) s.kinds.push(target.kind);
    if (target?.mode && !s.modes.includes(target.mode)) s.modes.push(target.mode);
    this.#db.repos.settings.set(KEYS.paused, s);
    this.#db.repos.audit.insert({ actor: by, action: 'settings.pause', detail: target ?? { all: true } });
    return s;
  }

  /** Resuming everything also clears the kill switch. */
  resume(target: { kind?: string; mode?: string } | undefined, by: string): PauseState {
    const s = this.pauseState();
    if (!target || (!target.kind && !target.mode)) {
      s.all = false; s.kinds = []; s.modes = []; s.account_roles = []; s.spend_day = null;
      this.#db.repos.settings.delete(KEYS.killSwitch);
    }
    if (target?.kind) s.kinds = s.kinds.filter((k) => k !== target.kind);
    if (target?.mode) s.modes = s.modes.filter((m) => m !== target.mode);
    this.#db.repos.settings.set(KEYS.paused, s);
    this.#db.repos.audit.insert({ actor: by, action: 'settings.resume', detail: target ?? { all: true } });
    return s;
  }

  /** Pauses the crawlers that work as an account role (scout.refresh, when the login is lost). */
  pauseAccountRole(role: string, by: string, reason: string): PauseState {
    const s = this.pauseState();
    s.account_roles = [...new Set([...(s.account_roles ?? []), role])];
    this.#db.repos.settings.set(KEYS.paused, s);
    this.#db.repos.audit.insert({ actor: by, action: 'settings.pause_account_role', subject: role, detail: { reason } });
    return s;
  }

  resumeAccountRole(role: string, by: string): PauseState {
    const s = this.pauseState();
    if (!(s.account_roles ?? []).includes(role)) return s;
    s.account_roles = (s.account_roles ?? []).filter((r) => r !== role);
    this.#db.repos.settings.set(KEYS.paused, s);
    this.#db.repos.audit.insert({ actor: by, action: 'settings.resume_account_role', subject: role });
    return s;
  }

  accountRolePaused(role: string): boolean { return (this.pauseState().account_roles ?? []).includes(role); }

  /** guard's spend cap: pause all work, marked with the local day, so guard can lift only its own pause. */
  pauseForSpend(day: string, by: string, detail: unknown): PauseState {
    const s = this.pauseState();
    if (s.all && s.spend_day === day) return s;
    const wasAll = s.all;
    s.all = true;
    if (!wasAll) s.spend_day = day;
    this.#db.repos.settings.set(KEYS.paused, s);
    this.#db.repos.audit.insert({ actor: by, action: 'guard.spend_pause', detail });
    return s;
  }

  /** Lifts guard's spend pause on a new day (a person's own pause-all is left alone). */
  liftSpendPause(today: string, by: string): boolean {
    const s = this.pauseState();
    if (!s.all || !s.spend_day || s.spend_day === today) return false;
    s.all = false; s.spend_day = null;
    this.#db.repos.settings.set(KEYS.paused, s);
    this.#db.repos.audit.insert({ actor: by, action: 'guard.spend_resume', detail: { day: today } });
    return true;
  }

  /** Why a kind cannot run right now, or null. */
  blocked(kind: string): string | null {
    const k = this.killState();
    if (k) return `kill switch set at ${k.at} by ${k.by}`;
    const p = this.pauseState();
    // guard must keep running under its own spend pause, so it can lift it the next day.
    if (p.all && !(p.spend_day && kind === 'guard')) return p.spend_day ? `all work is paused: daily spend cap reached on ${p.spend_day}` : 'all work is paused';
    if (p.kinds.includes(kind)) return `job kind ${kind} is paused`;
    return null;
  }

  // Daemon lock ---------------------------------------------------------------

  lock(): DaemonLock | null { return this.#db.repos.settings.get<DaemonLock>(KEYS.daemonLock); }

  isLive(lock: DaemonLock | null, now = Date.now()): lock is DaemonLock {
    return !!lock && now - new Date(lock.heartbeat_at).getTime() < LOCK_STALE_MS;
  }

  /** Takes the daemon lock, refusing while another live lock exists. Returns the lock or the holder. */
  acquireLock(owner: string): { ok: true; lock: DaemonLock } | { ok: false; holder: DaemonLock } {
    return this.#db.tx(() => {
      const current = this.lock();
      if (this.isLive(current) && current.owner !== owner) return { ok: false as const, holder: current };
      const now = iso();
      const lock: DaemonLock = { pid: process.pid, host: hostname(), started_at: now, heartbeat_at: now, owner };
      this.#db.repos.settings.set(KEYS.daemonLock, lock);
      return { ok: true as const, lock };
    });
  }

  heartbeatLock(owner: string): boolean {
    return this.#db.tx(() => {
      const current = this.lock();
      if (!current || current.owner !== owner) return false;
      this.#db.repos.settings.set(KEYS.daemonLock, { ...current, heartbeat_at: iso() });
      return true;
    });
  }

  releaseLock(owner: string): void {
    this.#db.tx(() => {
      if (this.lock()?.owner === owner) this.#db.repos.settings.delete(KEYS.daemonLock);
    });
  }
}
