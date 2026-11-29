// Generates docs/config-reference.md from the basset.yaml Zod schema (core/config/schema.ts):
// every key with its type, default and whether it is required. CI fails when the file is stale
// (scripts/config-reference.test.ts). Regenerate: bun scripts/config-reference.ts --write
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configJsonSchema } from '../packages/core/src/index.ts';

export const REFERENCE_PATH = join(import.meta.dirname, '..', 'docs', 'config-reference.md');

/** Settings the design marks OPEN: they ship with the stated default behind config. */
const OPEN: Record<string, string> = {
  'review_pr.enabled': 'open question 2',
  'limits.evidence_retention_days': 'open question 11',
  'recheck.deployed_sha_url': 'design addendum 41',
};

type JS = { type?: string | string[]; properties?: Record<string, JS>; required?: string[]; default?: unknown; enum?: unknown[];
  anyOf?: JS[]; items?: JS; additionalProperties?: JS | boolean; propertyNames?: JS; const?: unknown; minimum?: number; maximum?: number;
  exclusiveMinimum?: number };

function typeOf(s: JS): string {
  if (s.const !== undefined) return `\`${JSON.stringify(s.const)}\``;
  if (s.enum) return s.enum.map((e) => `\`${String(e)}\``).join(' \\| ');
  if (s.anyOf) return [...new Set(s.anyOf.map(typeOf))].join(' \\| ');
  const t = Array.isArray(s.type) ? s.type.join(' | ') : s.type;
  if (t === 'array') return `list of ${s.items ? typeOf(s.items) : 'any'}`;
  if (t === 'object' && !s.properties) {
    const k = s.propertyNames?.enum ? `(${s.propertyNames.enum.join(', ')})` : 'string';
    const v = typeof s.additionalProperties === 'object' && Object.keys(s.additionalProperties).length ? typeOf(s.additionalProperties) : 'any';
    return `map ${k} → ${v}`;
  }
  if (t === 'integer' || t === 'number') {
    const lo = s.minimum ?? (s.exclusiveMinimum !== undefined ? `>${s.exclusiveMinimum}` : undefined);
    const hi = s.maximum !== undefined && s.maximum < Number.MAX_SAFE_INTEGER ? s.maximum : undefined;
    return lo !== undefined || hi !== undefined ? `${t} (${lo ?? ''}..${hi ?? ''})` : t;
  }
  return t ?? 'any';
}

const fmt = (v: unknown) => (v === undefined ? '' : `\`${JSON.stringify(v)}\``.replace(/\|/g, '\\|'));

function walk(s: JS, path: string, required: boolean, rows: string[][]): void {
  const obj = s.anyOf?.find((x) => x.properties) ?? s;
  const nullable = Boolean(s.anyOf?.some((x) => x.type === 'null'));
  if (path) {
    const open = OPEN[path] ? ` (OPEN: ${OPEN[path]})` : '';
    const def = s.default !== undefined && !(typeof s.default === 'object' && s.default !== null && !Array.isArray(s.default) && !Object.keys(s.default).length && obj.properties) ? fmt(s.default) : '';
    rows.push([`\`${path}\``, obj.properties ? (nullable ? 'section or `null`' : 'section') : typeOf(s), required && s.default === undefined ? 'yes' : '', def, open.trim()]);
  }
  if (obj.properties) {
    const req = new Set(obj.required ?? []);
    for (const [k, v] of Object.entries(obj.properties)) walk(v, path ? `${path}.${k}` : k, req.has(k), rows);
  }
  if (obj.items?.properties) walk(obj.items, `${path}[]`, false, rows);
}

export function renderReference(): string {
  const rows: string[][] = [];
  walk(configJsonSchema() as JS, '', true, rows);
  return [
    '# basset.yaml reference',
    '',
    '<!-- Generated from packages/core/src/config/schema.ts by `bun scripts/config-reference.ts --write`. Do not edit by hand: CI fails when this file is stale. -->',
    '',
    'Every key `basset.yaml` accepts, with its type and default. Unknown keys are errors. A string of the form `${NAME}` is read from the environment, and keys whose name contains `token`, `password` or `key` must hold such a reference. See [config.md](config.md) for how the sections fit together, and `examples/basset.yaml` for a complete config for the demo app.',
    '',
    '| Key | Type | Required | Default | Notes |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.join(' | ')} |`),
    '',
  ].join('\n');
}

if (import.meta.main) {
  const text = renderReference();
  if (process.argv.includes('--write')) { writeFileSync(REFERENCE_PATH, text); console.log(`wrote ${REFERENCE_PATH}`); }
  else if (process.argv.includes('--check')) {
    const cur = (() => { try { return readFileSync(REFERENCE_PATH, 'utf8'); } catch { return ''; } })();
    if (cur !== text) { console.error('docs/config-reference.md is stale: run bun scripts/config-reference.ts --write'); process.exit(1); }
  } else process.stdout.write(text);
}
