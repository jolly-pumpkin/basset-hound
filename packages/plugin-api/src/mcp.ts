// Basset MCP tools and the roles they answer (technical design, "MCP tools"). The role token
// decides which respond; every other role gets `forbidden`. Shared by the MCP server (which
// enforces it) and the harness adapters (which translate names into allowed-tool lists).
import type { Role } from './types.ts';

export interface ToolDef { name: string; roles: readonly Role[] }

// The scout uses "the same MCP browser tools as crawlers", and sink.messages for magic links.
const BROWSER_ROLES: readonly Role[] = ['scout', 'explore', 'crawl_ui', 'crawl_notify'];

export const MCP_TOOLS: readonly ToolDef[] = [
  { name: 'browser.navigate', roles: BROWSER_ROLES },
  { name: 'browser.click', roles: BROWSER_ROLES },
  { name: 'browser.type', roles: BROWSER_ROLES },
  { name: 'browser.select', roles: BROWSER_ROLES },
  { name: 'browser.press', roles: BROWSER_ROLES },
  { name: 'browser.snapshot', roles: BROWSER_ROLES },
  { name: 'browser.signals', roles: BROWSER_ROLES },
  // The account scout's long wait for an asynchronous account generator (design addendum 49).
  { name: 'browser.wait_until', roles: ['scout'] },
  { name: 'evidence.capture', roles: ['scout', 'crawl_ui', 'crawl_notify'] },   // "crawlers", and the scout
  { name: 'sink.messages', roles: ['scout', 'crawl_notify'] },
  { name: 'board.get_ticket', roles: ['classify', 'fix', 'revise'] },
  { name: 'board.candidates', roles: ['classify', 'fix', 'revise'] },
  { name: 'repo.repro', roles: ['fix', 'revise'] },
];

/** Tool names a role may call. */
export function toolsForRole(role: Role): string[] {
  return MCP_TOOLS.filter((t) => t.roles.includes(role)).map((t) => t.name);
}

/**
 * On the wire, dots become underscores (`board_get_ticket`): model APIs accept only
 * [a-zA-Z0-9_-] in tool names. Everything else (audit, allowed lists, docs) uses the dotted name.
 */
export function wireToolName(name: string): string { return name.replace(/\./g, '_'); }

export function toolFromWire(wire: string): ToolDef | undefined {
  return MCP_TOOLS.find((t) => wireToolName(t.name) === wire || t.name === wire);
}
