// Message sink contract: a message sent to a sink address is listed within 10 s, and get returns
// its raw content.
import { describe, expect, it } from 'vitest';
import type { MessageSink } from '../interfaces.ts';

export interface MessageSinkHarness {
  sink: MessageSink;
  channel: 'email' | 'sms';
  /** A sink address (email) or number (SMS) that the deployment's allowlist accepts. */
  address: string;
  /** Sends one message to `to` through the real path (SMTP to the sink, the SMS webhook, ...). */
  send(to: string, marker: string): Promise<void>;
  cleanup?(): Promise<void>;
}

const LISTED_WITHIN_MS = 10_000;

export function describeMessageSinkContract(name: string, factory: () => Promise<MessageSinkHarness>): void {
  describe(`MessageSink contract: ${name}`, () => {
    it('a message sent to a sink address is listed within 10 s and get returns raw content', async () => {
      const h = await factory();
      try {
        const since = new Date(Date.now() - 1000);
        const marker = `basset-contract-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await h.send(h.address, marker);
        const deadline = Date.now() + LISTED_WITHIN_MS;
        let found: Awaited<ReturnType<MessageSink['list']>>[number] | undefined;
        while (!found && Date.now() < deadline) {
          const list = await h.sink.list({ to: h.address, since, channel: h.channel });
          for (const m of list) {
            if (found) break;
            const full = await h.sink.get(m.id);
            if (full.raw.includes(marker)) found = full;
          }
          if (!found) await new Promise((r) => setTimeout(r, 250));
        }
        expect(found, `no message with ${marker} listed within 10 s`).toBeDefined();
        expect(found!.channel).toBe(h.channel);
        expect(found!.to.toLowerCase()).toContain(h.address.toLowerCase());
        expect(found!.raw).toContain(marker);
        expect(Number.isNaN(Date.parse(found!.receivedAt))).toBe(false);
        expect((await h.sink.get(found!.id)).raw).toBe(found!.raw);
      } finally { await h.cleanup?.(); }
    }, 30_000);

    it('clear, when supported, empties the address', async () => {
      const h = await factory();
      try {
        if (!h.sink.clear) return;
        await h.send(h.address, `basset-clear-${Date.now()}`);
        await new Promise((r) => setTimeout(r, 500));
        await h.sink.clear(h.address);
        expect(await h.sink.list({ to: h.address, since: new Date(0), channel: h.channel })).toEqual([]);
      } finally { await h.cleanup?.(); }
    }, 30_000);
  });
}
