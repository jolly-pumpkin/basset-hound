import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MCP_TOOLS, ROLES, toolsForRole, wireToolName } from '@basset/plugin-api';
import {
  callTool, mintRoleToken, newTokenSecret, startMcpServer, ToolRefusal, verifyRoleToken,
  type AuditEntry, type RunningMcpServer,
} from '../src/index.ts';

const secret = newTokenSecret();
const audit: AuditEntry[] = [];
const opts = {
  secret,
  audit: (e: AuditEntry) => audit.push(e),
  pending: { 'repo.repro': 'M6' } as const,
  backends: () => ({
    'board.get_ticket': (a: Record<string, unknown>) => ({ id: a.id, title: 'Saved but reverts' }),
    'browser.navigate': (a: Record<string, unknown>) => {
      if (String(a.path).startsWith('http')) throw new ToolRefusal('OFF_ALLOWLIST', 'host not allowed');
      return { url: a.path };
    },
  }),
};

describe('role tokens', () => {
  it('round-trips and rejects tampering, other secrets and expiry', () => {
    const t = mintRoleToken(secret, { role: 'classify', jobId: 'J', runId: 'R' });
    expect(verifyRoleToken(secret, t)).toMatchObject({ role: 'classify', jobId: 'J', runId: 'R' });
    expect(verifyRoleToken(newTokenSecret(), t)).toBeNull();
    const [p, s] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ role: 'fix', jobId: 'J', runId: 'R', exp: Date.now() + 1e6 })).toString('base64url');
    expect(verifyRoleToken(secret, `${forged}.${s}`)).toBeNull();
    expect(verifyRoleToken(secret, `${p}.x`)).toBeNull();
    expect(verifyRoleToken(secret, mintRoleToken(secret, { role: 'fix', jobId: 'J', runId: 'R', exp: Date.now() - 1 }))).toBeNull();
  });
});

describe('authorization (every tool x every role)', () => {
  const cases = MCP_TOOLS.flatMap((t) => ROLES.map((r) => [t.name, r] as const));
  it.each(cases)('%s as %s', async (tool, role) => {
    const before = audit.length;
    const r = await callTool(opts, { role, jobId: 'J', runId: 'R', exp: Date.now() + 1e6 }, wireToolName(tool), {});
    const allowed = toolsForRole(role).includes(tool);
    if (!allowed) {
      expect(r).toEqual({ isError: true, text: 'forbidden' });
      expect(audit.at(-1)).toMatchObject({ action: 'mcp.forbidden', subject: tool, actor: 'job:J' });
    } else {
      expect(r.text).not.toBe('forbidden');
    }
    expect(audit.length).toBe(before + 1);
  });
});

describe('over streamable HTTP', () => {
  let srv: RunningMcpServer;
  beforeAll(async () => { srv = await startMcpServer(opts); });
  afterAll(async () => { await srv.close(); });

  async function client(role: 'classify' | 'crawl_ui') {
    const token = mintRoleToken(secret, { role, jobId: 'J9', runId: 'R9' });
    const c = new Client({ name: 'test', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(srv.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return c;
  }

  it('lists tools with wire names and serves an in-role call', async () => {
    const c = await client('classify');
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toContain('board_get_ticket');
    const r = await c.callTool({ name: 'board_get_ticket', arguments: { id: 'T-1' } });
    expect(r.isError).toBe(false);
    expect(JSON.parse((r.content as { text: string }[])[0]!.text)).toEqual({ id: 'T-1', title: 'Saved but reverts' });
    await c.close();
  });

  it('returns forbidden for an out-of-role call and audits it', async () => {
    const c = await client('crawl_ui');
    const r = await c.callTool({ name: 'board_get_ticket', arguments: { id: 'T-1' } });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0]!.text).toBe('forbidden');
    expect(audit.at(-1)).toMatchObject({ action: 'mcp.forbidden', subject: 'board.get_ticket', actor: 'job:J9' });
    await c.close();
  });

  it('refusals and invalid args are audited', async () => {
    const c = await client('crawl_ui');
    const r = await c.callTool({ name: 'browser_navigate', arguments: { path: 'https://elsewhere.test/' } });
    expect((r.content as { text: string }[])[0]!.text).toMatch(/^refused: OFF_ALLOWLIST/);
    expect(audit.at(-1)).toMatchObject({ action: 'mcp.refused', subject: 'browser.navigate' });
    const bad = await c.callTool({ name: 'browser_navigate', arguments: { nope: 1 } });
    expect((bad.content as { text: string }[])[0]!.text).toMatch(/^invalid arguments/);
    await c.close();
  });

  it('rejects requests without a valid token with 401', async () => {
    const res = await fetch(srv.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    const res2 = await fetch(srv.url, { method: 'POST', headers: { authorization: 'Bearer junk' }, body: '{}' });
    expect(res2.status).toBe(401);
  });
});
