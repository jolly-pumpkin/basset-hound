import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  jsonSchemaFor, MissingSlotError, PROMPT_TEMPLATES, PROMPTS_DIR, readModeBlocks, readTemplate, render, roleOfTemplate,
  schemaFor, schemaForJson, slotsIn, stripAnnotations, type PromptTemplate,
} from '../index.ts';

function fullSlots(role: PromptTemplate): Record<string, string> {
  const s: Record<string, string> = {};
  for (const name of slotsIn(readTemplate(role))) s[name] = `<${name}>`;
  for (const block of Object.values(readModeBlocks())) for (const name of slotsIn(block)) s[name] = `<${name}>`;
  return s;
}

describe('prompt templates', () => {
  it.each(PROMPT_TEMPLATES)('%s has the eight-block shape the renderer needs', (role) => {
    const t = readTemplate(role);
    for (const tag of ['<role>', '<trust>', '<inputs>', '</inputs>', '<output>']) expect(t).toContain(tag);
  });

  it('revise is fix plus <review_comments> and REVIEWER_DISAGREEMENT', () => {
    const fix = readTemplate('fix');
    const revise = readTemplate('revise');
    expect(revise).toContain('<review_comments>{{review_comments}}</review_comments>');
    expect(revise).toContain('REVIEWER_DISAGREEMENT');
    const strip = (s: string) => s.split('\n').filter((l) => !/review_comments|REVIEWER_DISAGREEMENT/.test(l)).join('\n');
    expect(strip(revise)).toBe(strip(fix));
  });

  it('mode blocks cover the four crawler modes', () => {
    expect(Object.keys(readModeBlocks()).sort()).toEqual(['console', 'functional', 'usability', 'visual']);
  });

  it('strips slot annotations but keeps prose', () => {
    expect(stripAnnotations('<job>{{job_json}}</job>            # account role, depth')).toBe('<job>{{job_json}}</job>');
    expect(stripAnnotations('<candidates>              # top 5 by fingerprint')).toBe('<candidates>');
    expect(stripAnnotations('Use C# here  # not a slot line')).toBe('Use C# here  # not a slot line');
  });
});

describe('render', () => {
  it.each(PROMPT_TEMPLATES)('%s renders with every slot filled and splits out <inputs>', (role) => {
    const r = render(role, fullSlots(role), role === 'crawl_ui' ? { mode: 'functional' } : {});
    expect(r.systemPrompt).not.toContain('<inputs>');
    expect(r.systemPrompt).not.toMatch(/\{\{/);
    expect(r.input.startsWith('<inputs>')).toBe(true);
    expect(r.input).not.toMatch(/\{\{/);
    expect(r.input).not.toMatch(/\s{2,}#\s/);
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('classify.confirm runs as classify with its own hash and template path', () => {
    const c = render('classify.confirm', fullSlots('classify.confirm'));
    const d = render('classify', fullSlots('classify'));
    expect(c.role).toBe('classify');
    expect(c.template).toBe('classify.confirm');
    expect(c.templatePath).toBe('prompts/classify.confirm.md');
    expect(c.hash).not.toBe(d.hash);
    expect(roleOfTemplate('classify.confirm')).toBe('classify');
    expect(roleOfTemplate('fix')).toBe('fix');
  });

  it('a pre-built <inputs> block replaces the template inputs without changing the hash', () => {
    const a = render('classify', fullSlots('classify'));
    const b = render('classify', {}, { input: '<inputs>\n<ticket id="F1">x</ticket>\n</inputs>' });
    expect(b.input).toBe('<inputs>\n<ticket id="F1">x</ticket>\n</inputs>\n');
    expect(b.hash).toBe(a.hash);
  });

  it('refuses unfilled slots', () => {
    expect(() => render('explore', {})).toThrow(MissingSlotError);
  });

  it('hash ignores job inputs but changes with the template', () => {
    const a = render('explore', { ...fullSlots('explore'), url: '/a' });
    const b = render('explore', { ...fullSlots('explore'), url: '/b' });
    expect(a.input).not.toBe(b.input);
    expect(a.hash).toBe(b.hash);
    const ui1 = render('crawl_ui', fullSlots('crawl_ui'), { mode: 'functional' });
    const ui2 = render('crawl_ui', fullSlots('crawl_ui'), { mode: 'visual' });
    expect(ui1.hash).toBe(ui2.hash);
    expect(ui1.input).toContain('Slow pages under <perf.slow_ms> ms');
  });

  it('does not expand slot-like text inside values', () => {
    const r = render('explore', { ...fullSlots('explore'), trimmed_dom: 'x {{url}} y' });
    expect(r.input).toContain('x {{url}} y');
  });
});

describe('schemas', () => {
  const env = (role: string, result: unknown, extra: object = {}) => ({
    schema_version: '1', role, job_id: 'J1', outcome: 'done', refusal: null, result, notes_for_humans: null, ...extra,
  });

  it.each(PROMPT_TEMPLATES)('%s JSON Schema is flat: no oneOf, every property required, no extra keys', (role) => {
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const n = node as Record<string, unknown>;
      expect(n.oneOf).toBeUndefined();
      if (n.type === 'object' && n.properties) {
        expect(Object.keys(n.properties as object).sort()).toEqual([...(n.required as string[])].sort());
        expect(n.additionalProperties).toBe(false);
      }
      for (const v of Object.values(n)) walk(v);
    };
    walk(jsonSchemaFor(role));
  });

  it('accepts the doc examples and rejects drift', () => {
    expect(schemaFor('explore').safeParse(env('explore', {
      page_name: 'Billing settings', tasks: ['Change billing email'],
      risky_controls: [{ label: 'Delete', selector: '[data-danger]', why: 'destructive' }], looks_real_data: false,
    })).success).toBe(true);
    expect(schemaFor('explore').safeParse(env('crawl_ui', null)).success).toBe(false);
    expect(schemaFor('explore').safeParse({ ...env('explore', null), extra: 1 }).success).toBe(false);
    expect(schemaFor('fix').safeParse(env('fix', null, { outcome: 'refused',
      refusal: { code: 'PRODUCT_CALL', reason: 'pricing decision' } })).success).toBe(true);
    expect(schemaFor('fix').safeParse(env('fix', null, { outcome: 'refused',
      refusal: { code: 'NOPE', reason: 'x' } })).success).toBe(false);
    expect(schemaFor('revise').safeParse(env('revise', null, { outcome: 'refused',
      refusal: { code: 'REVIEWER_DISAGREEMENT', reason: 'x' } })).success).toBe(true);
  });

  it('a JSON Schema names its template, so adapters validate sub-templates with the right schema', () => {
    expect(jsonSchemaFor('classify.confirm').title).toBe('classify.confirm');
    expect(schemaForJson(jsonSchemaFor('classify.confirm'))).toBe(schemaFor('classify.confirm'));
    expect(schemaForJson(jsonSchemaFor('classify'))).toBe(schemaFor('classify'));
    expect(schemaForJson({ type: 'object' })).toBeUndefined();
    const judge = env('classify', { replay_results: [{ replay: 1, description: 'shows old value', verdict: 'present', evidence_ids: ['e1'] }],
      overall: 'confirmed' });
    expect(schemaFor('classify.confirm').safeParse(judge).success).toBe(true);
    expect(schemaFor('classify').safeParse(judge).success).toBe(false);
  });

  it('templates are the files on disk (no hidden copies)', () => {
    for (const role of PROMPT_TEMPLATES) {
      expect(readTemplate(role)).toBe(readFileSync(join(PROMPTS_DIR, `${role}.md`), 'utf8'));
    }
  });
});
