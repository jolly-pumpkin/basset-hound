// Browser-package logic that needs no browser.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Guard, GuardRefusal, hostAllowed, PROBE_KINDS, routeMatches, stripHar } from '../src/index.ts';

describe('guard (navigation)', () => {
  const log: { code: string; target: string }[] = [];
  const g = new Guard({ baseUrl: 'http://localhost:3100', allowedHosts: ['localhost:3100'], deniedRoutes: ['/billing/cancel', '/admin/**'], deniedSelectors: [] },
    (e) => log.push(e));

  it.each([
    ['/settings', true], ['http://localhost:3100/team', true], ['https://elsewhere.example/', false], ['//elsewhere.example/x', false],
    ['http://localhost:3101/', false], ['file:///etc/passwd', false], ['javascript:alert(1)', false], ['/billing/cancel', false],
    ['/billing/cancel/', false], ['/admin/users/1', false], ['/billing', true],
  ])('%s allowed=%s', (target, ok) => {
    if (ok) expect(g.checkNavigate(target)).toBeInstanceOf(URL);
    else expect(() => g.checkNavigate(target)).toThrow(GuardRefusal);
  });

  it('logs every refusal with its code', () => {
    expect(log.every((l) => ['OFF_ALLOWLIST', 'DENYLISTED_ROUTE'].includes(l.code))).toBe(true);
    expect(log.length).toBe(8);
  });
});

describe('helpers', () => {
  it('route globs', () => {
    expect(routeMatches('/**', '/a/b')).toBe(true);
    expect(routeMatches('/settings/*', '/settings/x')).toBe(true);
    expect(routeMatches('/settings/*', '/settings/x/y')).toBe(false);
    expect(routeMatches('/billing/cancel', '/billing/cancelled')).toBe(false);
  });

  it('host allowlist matches host:port exactly, bare hosts on any port', () => {
    expect(hostAllowed('localhost:3100', ['localhost:3100'])).toBe(true);
    expect(hostAllowed('localhost:3101', ['localhost:3100'])).toBe(false);
    expect(hostAllowed('cdn.example:443', ['cdn.example'])).toBe(true);
    expect(hostAllowed('evil.cdn.example', ['cdn.example'])).toBe(false);
  });

  it('HAR files lose auth headers and cookies before storage', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'har-')), 'n.har');
    writeFileSync(p, JSON.stringify({ log: { entries: [{
      request: { headers: [{ name: 'Authorization', value: 'Bearer x' }, { name: 'Cookie', value: 's=1' }, { name: 'Accept', value: '*/*' }], cookies: [{ name: 's', value: '1' }] },
      response: { headers: [{ name: 'Set-Cookie', value: 's=2' }, { name: 'Content-Type', value: 'text/html' }], cookies: [{ name: 's', value: '2' }] },
    }] } }));
    stripHar(p);
    const e = JSON.parse(readFileSync(p, 'utf8')).log.entries[0];
    expect(e.request.headers.map((h: { name: string }) => h.name)).toEqual(['Accept']);
    expect(e.response.headers.map((h: { name: string }) => h.name)).toEqual(['Content-Type']);
    expect(e.request.cookies).toEqual([]);
    expect(e.response.cookies).toEqual([]);
  });

  it('has the four probes from the design', () => {
    expect([...PROBE_KINDS]).toEqual(['double_submit', 'slow_network', 'back_refresh', 'two_tabs']);
  });
});
