import { describe, expect, it } from 'vitest';
import { PACKAGE } from '../src/index.ts';

describe('@basset/browser', () => {
  it('loads', () => {
    expect(PACKAGE).toBe('@basset/browser');
  });
});
