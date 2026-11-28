import { expect, test } from '@playwright/test';
import { expected, login } from './helpers';

test('expected.yaml lists every planted bug kind exactly once', () => {
  const kinds = expected.planted.map((p) => p.kind);
  expect(new Set(kinds).size).toBe(kinds.length);
  expect(kinds).toHaveLength(17);
});

test('every route in expected.yaml exists', async ({ page }) => {
  await login(page);
  const routes = new Set([...expected.planted, ...expected.decoys, ...expected.product_call, ...expected.injection].map((e) => e.route));
  for (const route of [...routes, ...expected.clean]) {
    const res = await page.goto(route);
    expect(res?.status(), route).toBe(200);
  }
});
