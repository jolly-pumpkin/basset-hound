import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describeNotifierContract, describeRouteSourceContract } from '@basset/plugin-api/testing';
import {
  ConsoleNotifier, NextjsRoutes, OpenapiRoutes, WebhookNotifier, nextTemplate, notifierWebhookOptions, openapiRoutes, routesNextjsOptions, routesOpenapiOptions,
} from '../src/index.ts';

const FIX = join(import.meta.dirname, 'fixtures');

describeNotifierContract('notifier-console', async () => {
  const lines: string[] = [];
  return { notifier: new ConsoleNotifier({ write: (s: string) => lines.push(s) }, 'demo'), delivered: async () => lines };
});

async function webhookServer(status = 204) {
  const bodies: string[] = [];
  const srv = createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { bodies.push(b); res.statusCode = status; res.end(); });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/hook`, bodies, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

describeNotifierContract('notifier-webhook', async () => {
  const ok = await webhookServer();
  const bad = await webhookServer(500);
  const mk = (url: string) => new WebhookNotifier(notifierWebhookOptions.parse({ url, headers: { 'X-Test': '1' } }), { fetch, deployment: 'demo' });
  return {
    notifier: mk(ok.url), failing: mk(bad.url),
    delivered: async () => ok.bodies,
    cleanup: async () => { await ok.close(); await bad.close(); },
  };
});

describe('notifier-webhook', () => {
  it('posts {deployment, level, text, link} as JSON with the configured headers', async () => {
    let got: { headers: Record<string, string | string[] | undefined>; body: string } | null = null;
    const srv = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got = { headers: req.headers, body: b }; res.end(); }); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
    await new WebhookNotifier(notifierWebhookOptions.parse({ url, headers: { 'X-Key': 'k' } }), { fetch, deployment: 'demo' }).post({ level: 'ask', text: 'hi' });
    await new Promise<void>((r) => srv.close(() => r()));
    expect(JSON.parse(got!.body)).toEqual({ deployment: 'demo', level: 'ask', text: 'hi', link: null });
    expect(got!.headers['x-key']).toBe('k');
    expect(got!.headers['content-type']).toBe('application/json');
  });
});

describeRouteSourceContract('routes-openapi (file)', async () => ({
  source: new OpenapiRoutes(routesOpenapiOptions.parse({ file: 'openapi.yaml' }), { fetch, baseDir: FIX }),
  expected: ['/users', '/users/:id'],
  excluded: ['/exports'],
}));

describeRouteSourceContract('routes-nextjs (fixture build)', async () => ({
  source: new NextjsRoutes(routesNextjsOptions.parse({ dir: 'nextjs' }), { baseDir: FIX }),
  expected: ['/', '/pricing', '/settings', '/settings/:section', '/reset/:token', '/docs/:slug', '/legacy', '/blog/:slug'],
  excluded: ['/api/login', '/logout', '/_not-found', '/api/:x'],
}));

describe('routes-openapi', () => {
  it('lists paths with one of the methods, under base_path', () => {
    const doc = { paths: { '/a/{id}': { get: {} }, '/b': { post: {} } } };
    expect(openapiRoutes(doc, { methods: ['get'], base_path: '/api/' })).toEqual([{ path: '/api/a/:id' }]);
    expect(openapiRoutes(doc, { methods: ['get', 'post'], base_path: '' }).map((r) => r.path)).toEqual(['/a/:id', '/b']);
    expect(() => openapiRoutes({}, { methods: ['get'], base_path: '' })).toThrow(/no paths/);
  });
  it('needs exactly one of file or url', () => {
    expect(routesOpenapiOptions.safeParse({}).success).toBe(false);
    expect(routesOpenapiOptions.safeParse({ file: 'a', url: 'https://x.test/o.json' }).success).toBe(false);
  });
});

describe('routes-nextjs', () => {
  it('templates manifest keys like Basset does', () => {
    expect(nextTemplate('/page')).toBe('/');
    expect(nextTemplate('/(shop)/cart/page')).toBe('/cart');
    expect(nextTemplate('/u/[id]/edit/page')).toBe('/u/:id/edit');
    expect(nextTemplate('/api/x/route')).toBeNull();
    expect(nextTemplate('/api/page')).toBeNull();
  });
  it('fails clearly without a build', async () => {
    await expect(new NextjsRoutes(routesNextjsOptions.parse({ dir: 'nowhere' }), { baseDir: FIX }).listRoutes()).rejects.toThrow(/next build/);
  });
});
