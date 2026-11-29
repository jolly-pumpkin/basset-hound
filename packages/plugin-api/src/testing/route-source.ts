// RouteSource contract: listRoutes returns path templates (leading slash, no host, no query, no
// duplicates, parameters as :name), including every path the fixture is known to hold.
import { describe, expect, it } from 'vitest';
import type { RouteSource } from '../interfaces.ts';

export interface RouteSourceHarness {
  source: RouteSource;
  /** Templates the source must return for its fixture (e.g. '/users/:id'). */
  expected: string[];
  /** Paths it must not return (internal or API routes it is meant to drop). */
  excluded?: string[];
  cleanup?(): Promise<void>;
}

export function describeRouteSourceContract(name: string, factory: () => Promise<RouteSourceHarness>): void {
  describe(`RouteSource contract: ${name}`, () => {
    it('lists path templates, including the expected ones', async () => {
      const h = await factory();
      try {
        const routes = await h.source.listRoutes();
        const paths = routes.map((r) => r.path);
        for (const p of paths) {
          expect(p.startsWith('/'), `${p} starts with /`).toBe(true);
          expect(p, 'no host, query or fragment').not.toMatch(/^\/\/|[?#]/);
          expect(p, 'parameters are :name').not.toMatch(/[[\]{}]/);
        }
        expect(new Set(paths).size).toBe(paths.length);
        for (const e of h.expected) expect(paths).toContain(e);
        for (const x of h.excluded ?? []) expect(paths).not.toContain(x);
        for (const r of routes) if (r.roles !== undefined) expect(Array.isArray(r.roles)).toBe(true);
      } finally { await h.cleanup?.(); }
    });
  });
}
