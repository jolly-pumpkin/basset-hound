// The built-in SMS webhook sink: POST /sms stores allowlisted messages in `messages`; a non-sink
// recipient is refused and nothing is stored. It passes the MessageSink contract suite.
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeMessageSinkContract } from '@basset/plugin-api/testing';
import type { EvidenceStore } from '@basset/plugin-api';
import { createContext, pluginsFor, SmsWebhookSink, startSmsWebhook, type CoreContext, type RunningSmsWebhook } from '../src/index.ts';
import { silentLog, testConfig, tmpDir } from './helpers.ts';

let ctx: CoreContext;
let hook: RunningSmsWebhook;
let store: EvidenceStore;
let cleanup: () => void;
const SINK_NUMBER = '+15005550006';

beforeAll(async () => {
  const t = tmpDir(); cleanup = t.cleanup;
  ctx = createContext(testConfig({ db: join(t.dir, 'basset.db'), evidence: { plugin: 'evidence-local', options: { dir: join(t.dir, 'evidence') } },
    notifications: { enabled: true, sink: { sms: 'sink-sms-webhook' }, sink_allowlist: { phone_numbers: [SINK_NUMBER] } } }),
  { log: silentLog(), runner: 'local', baseDir: t.dir });
  store = await (await pluginsFor(ctx)).create('evidence', 'evidence-local', { dir: join(t.dir, 'evidence') });
  hook = await startSmsWebhook({ db: ctx.db, store, host: '127.0.0.1', port: 0, allowlist: [SINK_NUMBER] });
});
afterAll(async () => { await hook.close(); ctx.db.close(); cleanup(); });

const post = (body: unknown) => fetch(hook.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('sink-sms-webhook', () => {
  it('stores an allowlisted SMS and refuses any other recipient', async () => {
    const ok = await post({ to: '+1 500 555 0006', from: '+15005550001', body: 'Your code is 731905.' });
    expect(ok.status).toBe(201);
    const { id } = await ok.json() as { id: string };
    expect(ctx.db.repos.messages.get(id)).toMatchObject({ channel: 'sms', sink: 'sink-sms-webhook', to_addr: SINK_NUMBER, from_addr: '+15005550001' });
    const bad = await post({ to: '+14155550123', from: '+15005550001', body: 'hi' });
    expect(bad.status).toBe(403);
    expect(ctx.db.repos.messages.list({ to: '+14155550123' })).toEqual([]);
    expect(ctx.db.repos.audit.list().some((a) => a.action === 'sms.refused')).toBe(true);
    expect((await post('not json')).status).toBe(400);
    expect((await fetch(`${hook.url}/health`)).status).toBe(200);
  });

  describeMessageSinkContract('sink-sms-webhook', async () => ({
    sink: new SmsWebhookSink(ctx.db, store), channel: 'sms', address: SINK_NUMBER,
    send: async (to, marker) => { const r = await post({ to, from: '+15005550001', body: `Code ${marker}` }); if (r.status !== 201) throw new Error(`webhook ${r.status}`); },
  }));
});
