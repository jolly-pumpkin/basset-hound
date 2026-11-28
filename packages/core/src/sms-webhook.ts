// sink-sms-webhook (built in; technical design, "Notifications"): a small HTTP endpoint inside the
// Basset process, POST /sms with JSON {to, from, body}, that writes to `messages`. Staging's SMS
// provider, or a provider stub (the demo app), posts there. It listens on
// notifications.sms_webhook (127.0.0.1:4318 by default) in the daemon and in any process that runs
// crawl.notify. A recipient outside notifications.sink_allowlist.phone_numbers is refused and
// nothing is stored. The MessageSink side reads `messages`; clear() is non-destructive: it records
// a per-number cut-off, so earlier messages stay on record.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CapturedMessage, EvidenceStore, MessageSink } from '@basset/plugin-api';
import { iso } from './clock.ts';
import type { Db } from './db/index.ts';
import { ulid } from './ids.ts';

export const SMS_SINK = 'sink-sms-webhook';
const MAX_BODY = 64 * 1024;

export interface SmsWebhookOptions {
  db: Db;
  store: EvidenceStore;
  host: string;
  port: number;
  allowlist: readonly string[];
}

export interface RunningSmsWebhook { url: string; port: number; close(): Promise<void> }

const normPhone = (s: string) => s.replace(/[^\d+]/g, '');

/** Stores one SMS (shared by the HTTP endpoint and tests). Returns the message id, or null if refused. */
export async function receiveSms(o: Pick<SmsWebhookOptions, 'db' | 'store' | 'allowlist'>, m: { to: string; from?: string | null; body: string }): Promise<string | null> {
  const to = normPhone(m.to);
  if (!o.allowlist.map(normPhone).includes(to)) {
    o.db.repos.audit.insert({ actor: SMS_SINK, action: 'sms.refused', subject: to || m.to, detail: { reason: 'recipient not in sink_allowlist.phone_numbers' } });
    return null;
  }
  const id = ulid();
  const receivedAt = iso();
  const raw = JSON.stringify({ to, from: m.from ?? null, body: m.body, received_at: receivedAt });
  const ref = await o.store.put(SMS_SINK, `${id}.json`, Buffer.from(raw, 'utf8'), 'application/json');
  o.db.repos.messages.insert({ id, channel: 'sms', sink: SMS_SINK, to, from: m.from ?? null, receivedAt, rawUri: ref.uri });
  return id;
}

export async function startSmsWebhook(o: SmsWebhookOptions): Promise<RunningSmsWebhook> {
  const server: Server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/sms/health') return reply(200, { ok: true, sink: SMS_SINK });
    if (req.method !== 'POST' || path !== '/sms') return reply(404, { error: 'not found' });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
    req.on('end', () => {
      void (async () => {
        if (size > MAX_BODY) return reply(413, { error: 'too large' });
        let m: { to?: unknown; from?: unknown; body?: unknown };
        try { m = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof m; } catch { return reply(400, { error: 'expected JSON {to, from, body}' }); }
        if (typeof m.to !== 'string' || typeof m.body !== 'string') return reply(400, { error: 'expected JSON {to, from, body}' });
        const id = await receiveSms(o, { to: m.to, from: typeof m.from === 'string' ? m.from : null, body: m.body });
        return id ? reply(201, { id }) : reply(403, { error: 'recipient is not a test sink number' });
      })().catch((e: unknown) => reply(500, { error: (e as Error).message }));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(o.port, o.host, resolve); });
  const port = (server.address() as AddressInfo).port;
  return { url: `http://${o.host}:${port}/sms`, port, close: () => new Promise((r) => server.close(() => r())) };
}

/** The MessageSink over `messages` rows the webhook wrote. */
export class SmsWebhookSink implements MessageSink {
  readonly #db: Db;
  readonly #store: EvidenceStore;
  constructor(db: Db, store: EvidenceStore) { this.#db = db; this.#store = store; }

  #cutoff(to: string): string | null { return this.#db.repos.settings.get<string>(`sms_sink:cleared:${normPhone(to)}`); }

  async list(q: { to?: string; since: Date; channel: 'email' | 'sms' }): Promise<CapturedMessage[]> {
    if (q.channel !== 'sms') return [];
    const cut = q.to ? this.#cutoff(q.to) : null;
    const since = [q.since.toISOString(), cut ?? ''].sort().at(-1)!;
    const rows = this.#db.repos.messages.list({ sink: SMS_SINK, channel: 'sms', to: q.to ? normPhone(q.to) : undefined, since })
      .filter((r) => !cut || r.received_at > cut);
    return rows.map((r) => ({ id: r.id, channel: 'sms' as const, to: r.to_addr, from: r.from_addr, subject: null, receivedAt: r.received_at, raw: '' }));
  }

  async get(id: string): Promise<CapturedMessage> {
    const r = this.#db.repos.messages.get(id);
    if (!r || r.sink !== SMS_SINK) throw new Error(`${SMS_SINK}: no message ${id}`);
    const raw = (await this.#store.get(r.raw_uri)).toString('utf8');
    return { id: r.id, channel: 'sms', to: r.to_addr, from: r.from_addr, subject: null, receivedAt: r.received_at, raw };
  }

  async clear(to: string): Promise<void> {
    this.#db.repos.settings.set(`sms_sink:cleared:${normPhone(to)}`, iso());
  }
}
