// Fills the `fingerprint` fields in fixtures/demo-app/expected.yaml by running each planted bug's
// detector against a running demo app (BASSET_DEMO_URL, default http://localhost:3100) and
// computing core/fingerprint.ts. Planted bugs found only by the AI crawler (ai.crawl_ui) are
// fingerprinted from the selector the crawl.ui handler records: the step target the crawler acted on.
//   bun scripts/fingerprints.ts            print
//   bun scripts/fingerprints.ts --write    update expected.yaml in place (comments kept)
import { readFileSync, writeFileSync } from 'node:fs';
import { fingerprint, templatePath } from '../packages/core/src/index.ts';
import { detect, EXPECTED_PATH, launchBrowser, readExpected } from '../packages/core/test/demo-helpers.ts';

/** AI planted bugs: the selector the crawler acts on to show the bug (the Save button on /settings). */
export const AI_SELECTORS: Record<string, string> = { 'saved-but-reverts': 'role=button[name="Save"]' };

const base = process.env.BASSET_DEMO_URL ?? 'http://localhost:3100';
const browser = await launchBrowser();
const out: Record<string, string> = {};
try {
  for (const p of readExpected().planted) {
    if (p.detector.startsWith('ai.')) {
      out[p.id] = fingerprint({ surface: p.surface, routeTemplate: templatePath(p.route), kind: p.kind, signatureType: 'selector', signature: AI_SELECTORS[p.id]! });
      continue;
    }
    const fps = [...new Set(await detect(browser, base, p))].sort();
    if (!fps.length) throw new Error(`${p.id}: detector ${p.detector} found nothing on ${p.route}`);
    out[p.id] = fps[0]!;
  }
} finally { await browser.close(); }

let yaml = readFileSync(EXPECTED_PATH, 'utf8');
for (const [id, fp] of Object.entries(out)) {
  const re = new RegExp(`(\\{ id: ${id},[^\\n]*fingerprint: )(null|[0-9a-f]{64})( \\})`);
  if (!re.test(yaml)) throw new Error(`no fingerprint field for ${id}`);
  yaml = yaml.replace(re, `$1${fp}$3`);
}
if (process.argv.includes('--write')) writeFileSync(EXPECTED_PATH, yaml);
console.log(JSON.stringify(out, null, 2));
