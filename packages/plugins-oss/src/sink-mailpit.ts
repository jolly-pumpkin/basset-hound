// sink-mailpit: a MessageSink over Mailpit's REST API (technical design, "Notifications").
// Endpoints confirmed against Mailpit v1.33.1 (the version CI pins by digest):
//   GET    /api/v1/info                     reachability (basset doctor)
//   GET    /api/v1/search?query=to:<addr>   messages to one recipient, newest first
//   GET    /api/v1/messages                 every message, newest first
//   GET    /api/v1/message/<ID>/raw         raw MIME source
//   DELETE /api/v1/search?query=to:<addr>   delete one recipient's messages
import { z, type CapturedMessage, type MessageSink, type PluginContext } from '@basset/plugin-api';

export const sinkMailpitOptions = z.strictObject({
  url: z.url().default('http://localhost:8025'),
  /** Messages fetched per list call. */
  limit: z.number().int().positive().max(1000).default(200),
});
export type SinkMailpitOptions = z.output<typeof sinkMailpitOptions>;

interface MpAddress { Name: string; Address: string }
// List and search results carry Created; GET /api/v1/message/<ID> carries Date instead.
interface MpSummary { ID: string; From: MpAddress | null; To: MpAddress[] | null; Subject: string; Created?: string; Date?: string }

export class MailpitSink implements MessageSink {
  readonly #o: SinkMailpitOptions;
  readonly #ctx: PluginContext;
  constructor(o: SinkMailpitOptions, ctx: PluginContext) { this.#o = o; this.#ctx = ctx; }

  #url(path: string): string { return `${this.#o.url.replace(/\/+$/, '')}${path}`; }

  async #fetch(path: string, init?: RequestInit): Promise<Response> {
    const res = await this.#ctx.fetch(this.#url(path), init);
    if (!res.ok) throw new Error(`sink-mailpit: ${init?.method ?? 'GET'} ${path} -> ${res.status}`);
    return res;
  }

  /** Mailpit's version (reachability check). */
  async info(): Promise<{ version: string }> {
    const j = await (await this.#fetch('/api/v1/info')).json() as { Version: string };
    return { version: j.Version };
  }

  async list(q: { to?: string; since: Date; channel: 'email' | 'sms' }): Promise<CapturedMessage[]> {
    if (q.channel !== 'email') return [];
    const path = q.to ? `/api/v1/search?query=${encodeURIComponent(`to:${q.to}`)}&limit=${this.#o.limit}` : `/api/v1/messages?limit=${this.#o.limit}`;
    const j = await (await this.#fetch(path)).json() as { messages: MpSummary[] };
    return j.messages.filter((m) => Date.parse(m.Created ?? '') >= q.since.getTime())
      .sort((a, b) => (a.Created ?? '').localeCompare(b.Created ?? ''))
      .map((m) => this.#summary(m, ''));
  }

  #summary(m: MpSummary, raw: string): CapturedMessage {
    return { id: m.ID, channel: 'email', to: (m.To ?? []).map((t) => t.Address).join(', '), from: m.From?.Address ?? null,
      subject: m.Subject ?? null, receivedAt: new Date(m.Created ?? m.Date ?? Date.now()).toISOString(), raw };
  }

  async get(id: string): Promise<CapturedMessage> {
    const summary = await (await this.#fetch(`/api/v1/message/${encodeURIComponent(id)}`)).json() as MpSummary;
    const raw = await (await this.#fetch(`/api/v1/message/${encodeURIComponent(id)}/raw`)).text();
    return this.#summary(summary, raw);
  }

  async clear(to: string): Promise<void> {
    await this.#fetch(`/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`, { method: 'DELETE' });
  }
}

export function createMailpitSink(o: SinkMailpitOptions, ctx: PluginContext): MailpitSink { return new MailpitSink(o, ctx); }
