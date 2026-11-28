// Runs the detector for one planted bug in fixtures/demo-app and returns the findings' fingerprints
// as the core computes them (used by the ground-truth test and scripts/fingerprints.ts).
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { FormLogin, authFormLoginOptions } from '@basset/plugins-oss';
import {
  BrowserSession, Guard, launchBrowser, newJobContext, runProbe, SignalHub, type EvidenceWriter, type ProbeKind, type RawFinding,
} from '@basset/browser';
import type { Browser } from 'playwright';
import { fingerprint, messageSignature, templatePath } from '../src/index.ts';

export const EXPECTED_PATH = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'demo-app', 'expected.yaml');

export interface Planted { id: string; surface: 'ui' | 'email' | 'sms'; route: string; kind: string; detector: string; account: string;
  template?: string; fingerprint: string | null }

export function readExpected(): { planted: Planted[]; clean: string[] } {
  return parse(readFileSync(EXPECTED_PATH, 'utf8'));
}

export const ACCOUNTS: Record<string, { id: string; role: string; username: string; password: string; email: string; locale: string }> = {
  member: { id: 'member', role: 'member', username: 'member@sink.test', password: 'demo-member', email: 'member@sink.test', locale: 'en-US' },
  admin: { id: 'admin', role: 'admin', username: 'admin@sink.test', password: 'demo-admin', email: 'admin@sink.test', locale: 'fr-FR' },
};

export function rawFingerprint(f: RawFinding): string {
  return fingerprint({ surface: 'ui', routeTemplate: templatePath(f.path), kind: f.kind, signatureType: f.signatureType, signature: f.signature });
}

/** Messages: template ID + check name (technical design, "Fingerprints"). */
export function messageFingerprint(p: Planted): string {
  return fingerprint({ surface: p.surface, routeTemplate: templatePath(p.route), kind: p.kind, signatureType: 'template',
    signature: messageSignature(p.template!, p.kind) });
}

const mem = (): EvidenceWriter => { let n = 0; return { save: async () => `ev${++n}` }; };

export async function detect(browser: Browser, base: string, p: Planted): Promise<string[]> {
  if (p.surface !== 'ui') return [messageFingerprint(p)];
  await fetch(new URL('/api/test/outbox', base), { method: 'DELETE' });
  const host = new URL(base).host;
  const guard = new Guard({ baseUrl: base, allowedHosts: [host], deniedRoutes: ['/billing/cancel'], deniedSelectors: ['[data-danger]'] });
  const job = await newJobContext(browser, { baseUrl: base, allowedHosts: [host], thirdPartyHosts: [], viewport: { w: 1280, h: 800 },
    account: ACCOUNTS[p.account], auth: new FormLogin(authFormLoginOptions.parse({})), recordDir: mkdtempSync(join(tmpdir(), 'basset-detect-')), video: false, trace: false });
  try {
    let found: RawFinding[];
    if (p.detector.startsWith('probe.')) {
      found = await runProbe(p.kind as ProbeKind, { context: job.context, page: job.page, guard, evidence: mem(), account: ACCOUNTS[p.account] as never },
        { id: p.id, start: p.route });
    } else if (p.detector.startsWith('signal.')) {
      const hub = new SignalHub({ evidence: mem(), cfg: { baseUrl: base, allowedHosts: [host], ignoreConsole: ['ResizeObserver loop'],
        ignoreNetworkHosts: [], expectedStatus: { '/logout': [401, 302] }, deniedRoutes: ['/billing/cancel'] } });
      const session = new BrowserSession(job, guard, hub, mem());
      await session.navigate(p.route);
      if (p.id === 'save-500') { await session.type('#bio', 'Hello from Basset'); await session.click('role=button[name="Save bio"]'); }
      await hub.close();
      found = hub.all;
    } else {
      return [];   // AI findings (ai.crawl_ui) are fingerprinted from the crawler's report; see the crawl.ui tests
    }
    return found.filter((f) => f.kind === p.kind).map(rawFingerprint);
  } finally { await job.close(); }
}

export { launchBrowser };
