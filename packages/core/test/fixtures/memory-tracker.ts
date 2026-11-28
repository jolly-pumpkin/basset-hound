// A Tracker plugin for sync tests: an in-memory mirror the test drives through globalThis.
import { definePlugin, z, type ExternalChange, type TicketView, type Tracker } from '@basset/plugin-api';

export interface MemoryTrackerState {
  items: Map<string, TicketView & { externalId: string }>;
  changes: ExternalChange[];
  comments: { externalId: string; body: string }[];
}

const g = globalThis as unknown as { __memoryTracker?: MemoryTrackerState };
export function memoryTracker(): MemoryTrackerState {
  g.__memoryTracker ??= { items: new Map(), changes: [], comments: [] };
  return g.__memoryTracker;
}

class MemoryTracker implements Tracker {
  readonly id = 'tracker-memory';
  async upsertTicket(t: TicketView) {
    const s = memoryTracker();
    const prev = s.items.get(t.id);
    const externalId = prev?.externalId ?? String(s.items.size + 1);
    s.items.set(t.id, { ...t, externalId });
    return { externalId, url: `memory://${externalId}` };
  }
  async pullChanges(since: Date) { return memoryTracker().changes.filter((c) => Date.parse(c.at) >= since.getTime()); }
  async comment(externalId: string, body: string) { memoryTracker().comments.push({ externalId, body }); }
}

export default definePlugin({
  name: 'memory-tracker', apiVersion: 1,
  provides: { tracker: { 'tracker-memory': { options: z.strictObject({}), create: () => new MemoryTracker() } } },
});
