// Extracts the last top-level JSON object from free text (a harness's final message).

/** Returns the end index (exclusive) of the balanced {...} starting at `start`, or -1. */
function matchBrace(s: string, start: number): number {
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i + 1; }
  }
  return -1;
}

export function extractLastJsonObject(text: string): Record<string, unknown> | null {
  let last: Record<string, unknown> | null = null;
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('{', i);
    if (start < 0) break;
    const end = matchBrace(text, start);
    if (end < 0) { i = start + 1; continue; }
    try {
      const v = JSON.parse(text.slice(start, end)) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) { last = v as Record<string, unknown>; i = end; continue; }
    } catch { /* not JSON; try the next brace */ }
    i = start + 1;
  }
  return last;
}
