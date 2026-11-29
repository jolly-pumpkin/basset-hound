/// <reference lib="dom" />
// Trimmed DOM for browser.snapshot(): visible text, roles, test IDs and inputs, max 20 KB.
import type { Page } from 'playwright';

export const DOM_LIMIT = 20 * 1024;

export async function trimmedDom(page: Page): Promise<string> {
  const text = await page.evaluate(() => {
    const out: string[] = [];
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const walk = (el: Element, depth: number) => {
      if (!visible(el) || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG'].includes(el.tagName)) return;
      const attrs: string[] = [];
      for (const a of ['role', 'data-testid', 'aria-label', 'name', 'type', 'href', 'id', 'for', 'alt', 'placeholder', 'disabled', 'aria-busy']) {
        const v = el.getAttribute(a);
        if (v !== null) attrs.push(`${a}="${v.slice(0, 80)}"`);
      }
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
        // A password field's value is never shown (the scout types placeholders the core substitutes).
        attrs.push(`value="${el instanceof HTMLInputElement && el.type === 'password' ? (el.value ? '[hidden]' : '') : String(el.value).slice(0, 80)}"`);
        if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) attrs.push(`checked="${el.checked}"`);
      }
      const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent?.trim()).filter(Boolean).join(' ');
      const interesting = attrs.length || own || /^(H[1-6]|BUTTON|A|INPUT|SELECT|TEXTAREA|LABEL|FORM|TABLE|TR|TD|TH|LI|P|IMG|DIALOG)$/.test(el.tagName);
      if (interesting) out.push(`${'  '.repeat(Math.min(depth, 8))}<${el.tagName.toLowerCase()}${attrs.length ? ' ' + attrs.join(' ') : ''}>${own ? ' ' + own.slice(0, 200) : ''}`);
      for (const c of el.children) walk(c, interesting ? depth + 1 : depth);
    };
    walk(document.body, 0);
    return out.join('\n');
  });
  const buf = Buffer.from(text, 'utf8');
  return buf.length <= DOM_LIMIT ? text : buf.subarray(0, DOM_LIMIT - 20).toString('utf8') + '\n… (truncated)';
}
