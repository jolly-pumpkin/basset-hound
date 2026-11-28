// Shared setup for browser tests against fixtures/demo-app (started separately on BASSET_DEMO_URL).
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { parse } from 'yaml';
import { FormLogin, authFormLoginOptions } from '@basset/plugins-oss';
import { Guard, launchBrowser, newJobContext, SignalHub, type EvidenceWriter, type JobContext } from '../src/index.ts';

export const DEMO = process.env.BASSET_DEMO_URL ?? '';
export const demoEnabled = Boolean(DEMO);

export const expected = parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'fixtures', 'demo-app', 'expected.yaml'), 'utf8')) as {
  planted: { id: string; route: string; kind: string; detector: string; account: string; surface: string }[];
  clean: string[];
};

export const member = { id: 'member', role: 'member', username: 'member@sink.test', password: 'demo-member', email: 'member@sink.test', locale: 'en-US' };

export function memoryEvidence(): EvidenceWriter & { items: { id: string; kind: string; name: string; caption?: string }[] } {
  const items: { id: string; kind: string; name: string; caption?: string }[] = [];
  return { items, async save(e) { const id = `ev${items.length + 1}`; items.push({ id, kind: e.kind, name: e.name, caption: e.caption }); return id; } };
}

export const DENY = { selectors: ['[data-danger]', 'button:has-text("Delete account")'], routes: ['/billing/cancel'] };

export function guardFor(log: unknown[] = []): Guard {
  const host = new URL(DEMO || 'http://localhost:3100').host;
  return new Guard({ baseUrl: DEMO, allowedHosts: [host], deniedRoutes: DENY.routes, deniedSelectors: DENY.selectors }, (e) => log.push(e));
}

export async function resetDemo(): Promise<void> {
  await fetch(new URL('/api/test/outbox', DEMO), { method: 'DELETE' });
}

export async function openJob(browser: Browser, viewport = { w: 1280, h: 800 }): Promise<JobContext> {
  const host = new URL(DEMO).host;
  return newJobContext(browser, {
    baseUrl: DEMO, allowedHosts: [host], thirdPartyHosts: [], viewport, account: member,
    auth: new FormLogin(authFormLoginOptions.parse({ login_path: '/login' })),
    recordDir: mkdtempSync(join(tmpdir(), 'basset-browser-')), video: false, trace: false,
  });
}

export function hubFor(evidence: EvidenceWriter): SignalHub {
  return new SignalHub({
    evidence,
    cfg: { baseUrl: DEMO, allowedHosts: [new URL(DEMO).host], ignoreConsole: ['ResizeObserver loop'], ignoreNetworkHosts: [],
      expectedStatus: { '/logout': [401, 302] }, deniedRoutes: DENY.routes },
  });
}

export { launchBrowser };
