// routes-nextjs against the demo app's real build (fixtures/demo-app/.next, built by CI's browser
// job before the suite runs). Skipped when there is no build.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describeRouteSourceContract } from '@basset/plugin-api/testing';
import { describe, it } from 'vitest';
import { NextjsRoutes, routesNextjsOptions } from '../src/index.ts';

const DEMO = join(import.meta.dirname, '..', '..', '..', 'fixtures', 'demo-app');
const built = existsSync(join(DEMO, '.next', 'routes-manifest.json'));

if (built) {
  describeRouteSourceContract('routes-nextjs (demo app build)', async () => ({
    source: new NextjsRoutes(routesNextjsOptions.parse({ dir: DEMO }), { baseDir: '.' }),
    expected: ['/', '/login', '/team', '/settings', '/settings/account', '/settings/timezone', '/billing', '/billing/plans', '/reset/:token', '/inbox'],
    excluded: ['/logout', '/api/login', '/api/notify/:template', '/_not-found', '/_global-error'],
  }));
} else {
  describe('routes-nextjs (demo app build)', () => { it.skip('needs `bun run build` in fixtures/demo-app', () => {}); });
}
