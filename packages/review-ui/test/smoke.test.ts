import { describe, expect, it } from 'vitest';
import { PACKAGE } from '../src/index.ts';

describe('@basset/review-ui', () => {
  it('loads', () => {
    expect(PACKAGE).toBe('@basset/review-ui');
  });
});
