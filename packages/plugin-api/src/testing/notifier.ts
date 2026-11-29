// Notifier contract: post resolves for every level, with and without a link, and delivers the text
// (and link) to wherever the notifier writes; a failed delivery rejects, so the core can log it.
import { describe, expect, it } from 'vitest';
import type { Notifier } from '../interfaces.ts';

export interface NotifierHarness {
  notifier: Notifier;
  /** Everything the notifier delivered so far, as text (captured output, received request bodies). */
  delivered(): Promise<string[]>;
  /** A notifier of the same kind whose destination fails (a refused webhook, ...), if one can fail. */
  failing?: Notifier;
  cleanup?(): Promise<void>;
}

export function describeNotifierContract(name: string, factory: () => Promise<NotifierHarness>): void {
  describe(`Notifier contract: ${name}`, () => {
    it('post delivers the text for every level, and the link when given', async () => {
      const h = await factory();
      try {
        for (const level of ['info', 'ask', 'alert'] as const) {
          const marker = `basset-contract-${level}-${Math.random().toString(36).slice(2, 8)}`;
          await h.notifier.post({ level, text: marker });
          await h.notifier.post({ level, text: `${marker}-linked`, link: 'http://127.0.0.1:4317/tickets/T1' });
          const out = (await h.delivered()).join('\n');
          expect(out).toContain(marker);
          expect(out).toContain(`${marker}-linked`);
          expect(out).toContain('http://127.0.0.1:4317/tickets/T1');
        }
      } finally { await h.cleanup?.(); }
    }, 30_000);

    it('a failed delivery rejects', async () => {
      const h = await factory();
      try {
        if (!h.failing) return;
        await expect(h.failing.post({ level: 'alert', text: 'x' })).rejects.toThrow();
      } finally { await h.cleanup?.(); }
    }, 30_000);
  });
}
