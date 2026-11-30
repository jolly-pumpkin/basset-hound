import { JOB_KINDS } from '../config/schema.ts';
import { classifyHandler } from './classify.ts';
import { crawlNotifyHandler } from './crawl-notify.ts';
import { echoHandler } from './echo.ts';
import { crawlUiHandler } from './crawl-ui.ts';
import { guardHandler } from './guard.ts';
import { mapExploreHandler } from './map-explore.ts';
import { probeTimingHandler } from './probe-timing.ts';
import { syncHandler } from './sync.ts';
import { fixHandler } from './fix.ts';
import { reviseHandler } from './revise.ts';
import { verifyHandler } from './verify.ts';
import { scoutRefreshHandler } from './scout-refresh.ts';
import { digestHandler } from './digest.ts';
import { housekeepingHandler } from './housekeeping.ts';
import { recheckHandler } from './recheck.ts';
import { accountsCreateHandler, accountsMaintainHandler } from './accounts.ts';
import type { JobHandler } from './types.ts';

const MILESTONE: Record<string, string> = {
  'map.explore': 'M3', 'crawl.ui': 'M3', 'probe.timing': 'M3', classify: 'M4', sync: 'M4',
  'crawl.notify': 'M5', fix: 'M6', verify: 'M6', revise: 'M6', recheck: 'M7', digest: 'M7', housekeeping: 'M7', 'scout.refresh': 'M3',
};

export function notImplemented(kind: string): JobHandler {
  return {
    kind,
    implemented: false,
    async handle() {
      throw new Error(`job kind ${kind} is not implemented yet (lands in ${MILESTONE[kind] ?? 'a later milestone'})`);
    },
  };
}

export class JobRegistry {
  readonly #handlers = new Map<string, JobHandler>();

  register(h: JobHandler): this { this.#handlers.set(h.kind, h); return this; }
  get(kind: string): JobHandler | undefined { return this.#handlers.get(kind); }
  kinds(): string[] { return [...this.#handlers.keys()]; }
  implementedKinds(): string[] { return [...this.#handlers.values()].filter((h) => h.implemented).map((h) => h.kind); }
}

export function defaultRegistry(): JobRegistry {
  const r = new JobRegistry();
  for (const k of JOB_KINDS) r.register(notImplemented(k));
  r.register(guardHandler);
  r.register(mapExploreHandler);
  r.register(crawlUiHandler);
  r.register(probeTimingHandler);
  r.register(classifyHandler);
  r.register(syncHandler);
  r.register(crawlNotifyHandler);
  r.register(fixHandler);
  r.register(verifyHandler);
  r.register(reviseHandler);
  r.register(scoutRefreshHandler);
  r.register(digestHandler);
  r.register(housekeepingHandler);
  r.register(recheckHandler);
  r.register(accountsCreateHandler);
  r.register(accountsMaintainHandler);
  r.register(echoHandler);
  return r;
}
