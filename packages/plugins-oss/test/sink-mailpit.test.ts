// sink-mailpit through the MessageSink contract suite, against a real Mailpit (CI's browser job
// runs one as a service container, pinned by digest). Skipped unless BASSET_MAILPIT_URL is set.
import { createConnection } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { PluginContext } from '@basset/plugin-api';
import { describeMessageSinkContract } from '@basset/plugin-api/testing';
import { MailpitSink, sinkMailpitOptions } from '../src/index.ts';

const URL_ = process.env.BASSET_MAILPIT_URL ?? '';
const SMTP = process.env.BASSET_MAILPIT_SMTP ?? 'localhost:1025';

const ctx: PluginContext = { logger: { debug() {}, info() {}, warn() {}, error() {} }, fetch,
  kv: { get: async () => null, set: async () => {}, delete: async () => {} }, deployment: 'test', baseDir: '.' };

/** A minimal SMTP client (plain, no auth): enough to put one message into Mailpit. */
export async function smtpSend(hostPort: string, o: { from: string; to: string; subject: string; text: string; headers?: Record<string, string> }): Promise<void> {
  const [host, port] = hostPort.split(':');
  const sock = createConnection({ host, port: Number(port) });
  sock.setEncoding('utf8');
  let buf = '';
  const waitFor = (code: string) => new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`SMTP: no ${code} (got ${buf.slice(-200)})`)), 10_000);
    const check = () => { const lines = buf.split('\r\n').filter(Boolean); const last = lines.at(-1) ?? '';
      if (new RegExp(`^${code} `).test(last)) { clearTimeout(t); buf = ''; sock.off('data', on); resolve(); } else if (/^[45]\d\d /.test(last)) { clearTimeout(t); reject(new Error(`SMTP: ${last}`)); } };
    const on = (d: string) => { buf += d; check(); };
    sock.on('data', on); check();
  });
  const send = (l: string) => sock.write(`${l}\r\n`);
  await waitFor('220'); send('EHLO basset.test'); await waitFor('250');
  send(`MAIL FROM:<${o.from}>`); await waitFor('250'); send(`RCPT TO:<${o.to}>`); await waitFor('250');
  send('DATA'); await waitFor('354');
  const hdr = Object.entries(o.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  send(`From: ${o.from}\r\nTo: ${o.to}\r\nSubject: ${o.subject}\r\n${hdr}MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${o.text}\r\n.`);
  await waitFor('250'); send('QUIT'); sock.end();
}

describe.skipIf(!URL_)('sink-mailpit', () => {
  describeMessageSinkContract('sink-mailpit', async () => {
    const sink = new MailpitSink(sinkMailpitOptions.parse({ url: URL_ }), ctx);
    return { sink, channel: 'email', address: `contract-${Math.random().toString(36).slice(2, 8)}@sink.test`,
      send: (to, marker) => smtpSend(SMTP, { from: 'no-reply@demo.test', to, subject: `contract ${marker}`, text: `Body ${marker}`, headers: { 'X-Template': 'contract' } }) };
  });

  it('reports its version', async () => {
    const sink = new MailpitSink(sinkMailpitOptions.parse({ url: URL_ }), ctx);
    expect((await sink.info()).version).toMatch(/^v\d+\.\d+/);
  });
});
