import { describe, expect, it } from 'vitest';
import { PACKAGE } from '../src/index.ts';

describe('@basset/notify', () => {
  it('loads', () => {
    expect(PACKAGE).toBe('@basset/notify');
  });
});
