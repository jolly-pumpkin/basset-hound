import { describe, expect, it } from 'bun:test';
import { parsePatterns, scan } from './hygiene.ts';

describe('hygiene scan', () => {
  it('finds denylisted terms case-insensitively and skips binary files', () => {
    const patterns = parsePatterns('examplecorp\ninternal\\.example\\.net, ');
    expect(patterns).toHaveLength(2);
    const hits = scan([
      { path: 'a.md', text: 'hello\nWorks at ExampleCorp\n' },
      { path: 'b.ts', text: "const u = 'https://internal.example.net/x';" },
      { path: 'c.png', text: 'examplecorp\u0000' },
      { path: 'd.ts', text: 'clean' },
    ], patterns);
    expect(hits.map((h) => `${h.file}:${h.line}`)).toEqual(['a.md:2', 'b.ts:1']);
  });

  it('no patterns means nothing to check', () => {
    expect(parsePatterns(undefined)).toEqual([]);
    expect(parsePatterns('')).toEqual([]);
  });
});
