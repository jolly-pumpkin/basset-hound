// Public repo hygiene: fail on any tracked file containing a denylisted term
// (company names, internal domains). The list lives only in the DENYLIST_PATTERNS CI
// secret: one case-insensitive regex per line (or comma-separated). Unset = skipped.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export interface Hit { file: string; line: number; pattern: string }

export function parsePatterns(raw: string | undefined): RegExp[] {
  return (raw ?? '').split(/[\n,]/).map((s) => s.trim()).filter(Boolean).map((p) => new RegExp(p, 'i'));
}

export function scan(files: { path: string; text: string }[], patterns: RegExp[]): Hit[] {
  const hits: Hit[] = [];
  for (const f of files) {
    if (f.text.includes('\u0000')) continue;            // binary
    f.text.split('\n').forEach((line, i) => {
      for (const re of patterns) if (re.test(line)) hits.push({ file: f.path, line: i + 1, pattern: re.source });
    });
  }
  return hits;
}

if (import.meta.main ?? process.argv[1]?.endsWith('hygiene.ts')) {
  const patterns = parsePatterns(process.env.DENYLIST_PATTERNS);
  if (!patterns.length) {
    console.log('hygiene: DENYLIST_PATTERNS is not set; skipping the company-name check');
    process.exit(0);
  }
  const paths = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const files = paths.flatMap((path) => { try { return [{ path, text: readFileSync(path, 'utf8') }]; } catch { return []; } });
  const hits = scan(files, patterns);
  // Never echo the pattern itself: the list is secret.
  for (const h of hits) console.error(`hygiene: denylisted term in ${h.file}:${h.line}`);
  console.log(`hygiene: scanned ${files.length} files against ${patterns.length} pattern(s); ${hits.length} hit(s)`);
  process.exit(hits.length ? 1 : 0);
}
