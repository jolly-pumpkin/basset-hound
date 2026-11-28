// Injectable clock so scheduler tests can freeze time.
export interface Clock { now(): Date }

export const systemClock: Clock = { now: () => new Date() };

export class FrozenClock implements Clock {
  #t: number;
  constructor(at: Date | string) { this.#t = new Date(at).getTime(); }
  now(): Date { return new Date(this.#t); }
  set(at: Date | string): void { this.#t = new Date(at).getTime(); }
  advance(ms: number): void { this.#t += ms; }
}

/** ISO-8601 UTC with milliseconds, the same shape SQLite's strftime('%Y-%m-%dT%H:%M:%fZ') produces. */
export function iso(d: Date = new Date()): string {
  return d.toISOString();
}

/** SQL expression for "now" in the stored timestamp format. */
export const SQL_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
