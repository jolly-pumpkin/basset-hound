import { expect, test } from 'bun:test';
import { fingerprint, normalizeText } from '../src/fingerprint.ts';

test('normalizeText replaces numbers, UUIDs and hex', () => {
  expect(normalizeText('GET /api/u/42 failed  for 3f2a9c1d-1111-2222-3333-444455556666 at 0xdeadbeef'))
    .toBe('GET /api/u/<n> failed for <uuid> at <hex>');
});

test('fingerprint is stable under number changes and differs by kind', () => {
  const base = { surface: 'ui', routeTemplate: '/settings', kind: 'console_error', signatureType: 'message' as const };
  expect(fingerprint({ ...base, signature: 'Error 500 on try 1' })).toBe(fingerprint({ ...base, signature: 'Error 404 on try 2' }));
  expect(fingerprint({ ...base, signature: 'x' })).not.toBe(fingerprint({ ...base, kind: 'other', signature: 'x' }));
});
