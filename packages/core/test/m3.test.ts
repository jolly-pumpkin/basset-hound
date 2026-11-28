// M3 logic that needs no browser: fingerprints, path templating, route and mode picking, sitemap
// parsing, crawl.ui fan-out per surface, and basset map review.
import { afterAll, describe, expect, it } from 'vitest';
import {
  candidateRoutes, defaultRegistry, HARNESS_ENV, enqueueDueClockJobs, fingerprint, normalizeText, parseSitemap, pickMode, pickRoute, rng,
  templatePath, type RouteRow,
} from '../src/index.ts';
import { testContext } from './helpers.ts';

describe('harness credentials', () => {
  it('harnesses run on their CLI login: no API key is passed into a sandbox', () => {
    expect(Object.values(HARNESS_ENV).flat().filter((k) => /API_KEY/.test(k))).toEqual([]);
  });
});

describe('fingerprint', () => {
  it('normalizes numbers, UUIDs and hex in console and network signatures', () => {
    expect(normalizeText('GET /api/users/42/orders/9f1c2e3a-1b2c-4d5e-8f90-123456789abc 500'))
      .toBe('GET /api/users/<n>/orders/<uuid> <n>');
    expect(normalizeText('chunk 0xdeadbeef failed at a1b2c3d4e5f6')).toBe('chunk <hex> failed at <hex>');
  });

  it('is sha256(surface | route_template | kind | normalized signature)', () => {
    const a = fingerprint({ surface: 'ui', routeTemplate: '/users/:id', kind: 'console_error', signatureType: 'message', signature: 'Error at item 12' });
    const b = fingerprint({ surface: 'ui', routeTemplate: '/users/:id', kind: 'console_error', signatureType: 'message', signature: 'Error at item 99' });
    const c = fingerprint({ surface: 'ui', routeTemplate: '/users/:id', kind: 'network_error', signatureType: 'message', signature: 'Error at item 12' });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    // Selectors are not number-normalized: two different buttons stay different.
    const s1 = fingerprint({ surface: 'ui', routeTemplate: '/', kind: 'overflow', signatureType: 'selector', signature: '[data-testid="card-1"]' });
    const s2 = fingerprint({ surface: 'ui', routeTemplate: '/', kind: 'overflow', signatureType: 'selector', signature: '[data-testid="card-2"]' });
    expect(s1).not.toBe(s2);
  });
});

describe('templatePath', () => {
  it.each([
    ['/users/42', '/users/:id'],
    ['/users/9f1c2e3a-1b2c-4d5e-8f90-123456789abc/edit', '/users/:id/edit'],
    ['/reset/a1b2c3d4e5f6a7b8', '/reset/:id'],
    ['/invites/inv_00012', '/invites/:id'],
    ['/settings/', '/settings'],
    ['/settings?tab=2#x', '/settings'],
    ['http://localhost:3100/team', '/team'],
    ['/', '/'],
    ['/help/getting-started-guide', '/help/getting-started-guide'],
  ])('%s -> %s', (input, out) => expect(templatePath(input)).toBe(out));
});

describe('sitemap', () => {
  it('keeps same-origin <loc> paths only', () => {
    const xml = `<urlset><url><loc>http://localhost:3100/</loc></url><url><loc> http://localhost:3100/team?x=1&amp;y=2 </loc></url>
      <url><loc>https://elsewhere.example/a</loc></url></urlset>`;
    expect(parseSitemap(xml, 'http://localhost:3100')).toEqual(['/', '/team']);
  });
});

describe('route and mode picking', () => {
  const route = (t: string, status: RouteRow['status'], visited: string | null, weight = 1): RouteRow => ({
    id: t, path_template: t, title: null, source: 'seed', status, roles: '[]', tasks: '[]', weight, last_visited_at: visited,
    consecutive_404: 0, created_at: '', reviewed_at: null,
  });
  const now = Date.parse('2026-11-28T12:00:00Z');
  const fresh = '2026-11-28T11:00:00Z';
  const old = '2026-11-20T11:00:00Z';

  it('prefers stale routes', () => {
    const rs = [route('/a', 'active', fresh), route('/b', 'active', old), route('/c', 'active', fresh)];
    for (let s = 0; s < 20; s++) expect(pickRoute(rs, rng(s), now)!.path_template).toBe('/b');
  });

  it('weights toward pinned among stale routes, and falls back to random when nothing is stale', () => {
    const rs = [route('/p', 'pinned', null), route('/q', 'discovered', null)];
    const picks = Array.from({ length: 400 }, (_, s) => pickRoute(rs, rng(s), now)!.path_template);
    const pinned = picks.filter((p) => p === '/p').length / picks.length;
    expect(pinned).toBeGreaterThan(0.65);
    expect(pinned).toBeLessThan(0.85);
    const all = [route('/x', 'active', fresh), route('/y', 'active', fresh)];
    expect(new Set(Array.from({ length: 50 }, (_, s) => pickRoute(all, rng(s), now)!.path_template))).toEqual(new Set(['/x', '/y']));
  });

  it('is deterministic for a seed', () => {
    const rs = [route('/a', 'active', null), route('/b', 'active', null), route('/c', 'pinned', null)];
    expect(pickRoute(rs, rng(42), now)).toEqual(pickRoute(rs, rng(42), now));
  });

  const ctx = testContext({ crawl: { surfaces: [{ id: 'app', routes: ['/settings/**', '/team'], runs_per_day: 2 }, { id: 'off', routes: ['/**'], runs_per_day: 0 }] } });
  afterAll(() => ctx.cleanup());

  it('only offers modes that are not paused', () => {
    ctx.controls.pause({ mode: 'functional' }, 'human:t');
    ctx.controls.pause({ mode: 'console' }, 'human:t');
    ctx.controls.pause({ mode: 'visual' }, 'human:t');
    for (let s = 0; s < 20; s++) expect(pickMode(ctx, rng(s))).toBe('usability');
    ctx.controls.pause({ mode: 'usability' }, 'human:t');
    expect(pickMode(ctx, rng(1))).toBeUndefined();
    ctx.controls.resume(undefined, 'human:t');
  });

  it('candidate routes follow the surface globs and skip excluded, gone, denylisted and templated routes', () => {
    for (const t of ['/settings', '/settings/address', '/team', '/billing', '/users/:id', '/settings/old', '/settings/danger']) {
      ctx.db.repos.routes.upsert({ template: t, source: 'seed' });
    }
    ctx.db.repos.routes.review(ctx.db.repos.routes.byTemplate('/settings/old')!.id, { status: 'gone' });
    ctx.db.repos.denylist.propose({ kind: 'route', pattern: '/settings/danger', source: 'test', status: 'active' });
    expect(candidateRoutes(ctx, 'app').map((r) => r.path_template).sort()).toEqual(['/settings/address', '/team']);
  });

  it('crawl.ui is enqueued once per surface per slot (runs_per_day 0 is off)', () => {
    const clock = { now: () => new Date('2026-11-30T08:00:00Z') };
    const c2 = { ...ctx, clock };
    enqueueDueClockJobs(c2, defaultRegistry());
    clock.now = () => new Date('2026-11-30T09:00:05Z');     // a Monday, 09:00 slot
    const fired = enqueueDueClockJobs(c2, defaultRegistry()).filter((f) => f.kind === 'crawl.ui');
    expect(fired).toHaveLength(1);
    const jobs = ctx.db.repos.jobs.list({ kind: 'crawl.ui' });
    expect(jobs.map((j) => [j.subject, j.dedupe_key])).toEqual([['app', 'crawl.ui:app:2026-11-30T09:00:00.000Z']]);
  });

  it('route upserts union roles and tasks and never demote a pinned or reviewed route', () => {
    const { route: r1, created } = ctx.db.repos.routes.upsert({ template: '/x', source: 'pinned', tasks: ['Do x'], roles: ['member'] });
    expect(created).toBe(true);
    const { route: r2 } = ctx.db.repos.routes.upsert({ template: '/x', source: 'explore', tasks: ['Do y'], roles: ['admin'] });
    expect(r2.status).toBe('pinned');
    expect(JSON.parse(r2.tasks)).toEqual(['Do x', 'Do y']);
    expect(JSON.parse(r2.roles)).toEqual(['member', 'admin']);
    expect(r1.id).toBe(r2.id);
  });
});
