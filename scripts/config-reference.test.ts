// CI fails when docs/config-reference.md no longer matches the basset.yaml schema (design addendum 45).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REFERENCE_PATH, renderReference } from './config-reference.ts';

describe('config reference', () => {
  it('docs/config-reference.md is generated from the current schema (run bun scripts/config-reference.ts --write)', () => {
    const text = renderReference();
    expect(readFileSync(REFERENCE_PATH, 'utf8'), 'docs/config-reference.md is stale: run bun scripts/config-reference.ts --write').toBe(text);
    expect(text).toContain('| `scout.notes_token_cap` |');
    expect(text).toContain('OPEN: open question 2');
  });
});
