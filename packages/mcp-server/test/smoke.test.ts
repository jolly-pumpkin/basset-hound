import { describe, expect, it } from 'vitest';
import { PACKAGE } from '../src/index.ts';

describe('@basset/mcp-server', () => {
  it('loads', () => {
    expect(PACKAGE).toBe('@basset/mcp-server');
  });
});
