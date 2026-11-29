import type { Role } from '@basset/plugin-api';
import type { HarnessRegistry } from '@basset/harness';
import type { Board } from '../board.ts';
import type { Clock } from '../clock.ts';
import type { CommandRunner } from '../commands.ts';
import type { BassetConfig } from '../config/schema.ts';
import type { Controls } from '../control.ts';
import type { Db, JobRow } from '../db/index.ts';
import type { Logger } from '../log.ts';
import type { McpHub } from '../mcp.ts';
import type { Queue } from '../queue.ts';

/** Shared services every handler, worker and command receives. */
export interface CoreContext {
  db: Db;
  queue: Queue;
  board: Board;
  controls: Controls;
  config: BassetConfig;
  harnesses: HarnessRegistry;
  log: Logger;
  clock: Clock;
  /** Basset's MCP server (started on first use). Absent in contexts that run no agents. */
  mcp?: McpHub;
  /** Directory of basset.yaml (relative plugin paths and options resolve against it). */
  baseDir?: string;
  /** Runs the target repo's setup and test commands (sandboxed for real jobs). Default: local. */
  commands?: CommandRunner;
  /** Every secret value the config loaded (redaction: nothing secret reaches facts, notes or logs). */
  secrets?: string[];
}

export interface JobContext extends CoreContext {
  job: JobRow;
  params: Record<string, unknown>;
  actor: string;             // job:<id>
  signal: AbortSignal;
}

export interface JobResult { outcome: 'done' | 'nothing_found' | 'refused'; summary?: string }

export interface JobHandler {
  kind: string;
  role?: Role;
  /** false = registered so the kind is known, but not built yet (fails with a clear error). */
  implemented: boolean;
  /** Job-level timeout; defaults to the role's harness timeout, else 10 minutes. */
  timeoutMs?(ctx: CoreContext, job: JobRow): number;
  handle(job: JobRow, ctx: JobContext): Promise<JobResult>;
}

export class JobFailure extends Error {}
