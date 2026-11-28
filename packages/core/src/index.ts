import { defaultHarnesses, type HarnessRegistry } from '@basset/harness';
import { Board } from './board.ts';
import { systemClock, type Clock } from './clock.ts';
import type { BassetConfig } from './config/schema.ts';
import { Controls } from './control.ts';
import { openDb, type Db } from './db/index.ts';
import type { CoreContext } from './jobs/types.ts';
import { createLogger, type Logger } from './log.ts';
import { Queue } from './queue.ts';

export * from './board.ts';
export * from './clock.ts';
export * from './config/load.ts';
export * from './config/schema.ts';
export * from './control.ts';
export * from './daemon.ts';
export * from './db/index.ts';
export * from './errors.ts';
export * from './ids.ts';
export * from './jobs/guard.ts';
export * from './jobs/hooks.ts';
export * from './jobs/registry.ts';
export * from './jobs/types.ts';
export * from './log.ts';
export * from './queue.ts';
export * from './runtime.ts';
export * from './scheduler.ts';
export * from './worker.ts';

export interface ContextOptions {
  db?: Db;
  harnesses?: HarnessRegistry;
  log?: Logger;
  clock?: Clock;
  secrets?: string[];
}

export function createContext(config: BassetConfig, opts: ContextOptions = {}): CoreContext {
  const db = opts.db ?? openDb(config.db);
  return {
    db,
    queue: new Queue(db),
    board: new Board(db),
    controls: new Controls(db),
    config,
    harnesses: opts.harnesses ?? defaultHarnesses(),
    log: opts.log ?? createLogger({ secrets: opts.secrets, base: { deployment: config.name } }),
    clock: opts.clock ?? systemClock,
  };
}
