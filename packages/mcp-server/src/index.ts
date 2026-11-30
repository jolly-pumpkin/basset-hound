// Basset MCP server (technical design, "Browser, detection and notification tooling").
// Agents never drive Playwright, the board or the sink directly: they call these tools. A role
// token (minted by the core per run) decides which tools respond; any other call returns
// `forbidden`. Every call, allowed or refused, is audited through the injected `audit` sink.
// The server holds no state of its own; backends are injected by the core.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MCP_TOOLS, ROLES, toolFromWire, wireToolName, type Role } from '@basset/plugin-api';
import { z } from 'zod';

// ---------------------------------------------------------------------------------------------
// Role tokens: base64url(JSON claims) + '.' + base64url(HMAC-SHA256(secret, payload)).

export interface RoleClaims { role: Role; jobId: string; runId: string; exp: number }

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function newTokenSecret(): string { return randomBytes(32).toString('hex'); }

export function mintRoleToken(secret: string, claims: Omit<RoleClaims, 'exp'> & { exp?: number; ttlMs?: number }): string {
  const exp = claims.exp ?? Date.now() + (claims.ttlMs ?? 4 * 3600_000);
  const payload = b64(JSON.stringify({ role: claims.role, jobId: claims.jobId, runId: claims.runId, exp }));
  return `${payload}.${b64(createHmac('sha256', secret).update(payload).digest())}`;
}

export function verifyRoleToken(secret: string, token: string, now = Date.now()): RoleClaims | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const want = createHmac('sha256', secret).update(payload).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as RoleClaims;
    if (!ROLES.includes(c.role) || typeof c.jobId !== 'string' || typeof c.runId !== 'string') return null;
    if (typeof c.exp !== 'number' || c.exp < now) return null;
    return c;
  } catch { return null; }
}

// ---------------------------------------------------------------------------------------------
// Tool arguments (validated before any backend is called) and backends.

export const TOOL_ARGS = {
  'browser.navigate': z.strictObject({ path: z.string().min(1).max(2048) }),
  'browser.click': z.strictObject({ selector: z.string().min(1).max(500) }),
  'browser.type': z.strictObject({ selector: z.string().min(1).max(500), text: z.string().max(5000) }),
  'browser.select': z.strictObject({ selector: z.string().min(1).max(500), values: z.array(z.string().max(500)).max(20) }),
  'browser.press': z.strictObject({ key: z.string().min(1).max(50) }),
  'browser.snapshot': z.strictObject({}),
  'browser.signals': z.strictObject({}),
  'browser.wait_until': z.strictObject({ selector: z.string().min(1).max(500), reload_every_s: z.number().int().positive().max(600).optional(),
    timeout_s: z.number().int().positive().optional() }),
  'evidence.capture': z.strictObject({ label: z.string().min(1).max(200) }),
  'sink.messages': z.strictObject({ account: z.string().min(1).max(100) }),
  'board.get_ticket': z.strictObject({ id: z.string().min(1).max(100) }),
  'board.candidates': z.strictObject({ finding_id: z.string().min(1).max(100) }),
  'repo.repro': z.strictObject({ ticket_id: z.string().min(1).max(100) }),
} as const satisfies Record<string, z.ZodType>;

export type ToolName = keyof typeof TOOL_ARGS;

const DESCRIPTIONS: Record<ToolName, string> = {
  'browser.navigate': 'Navigate to a path on the app. Refuses hosts outside the allowlist and denylisted routes.',
  'browser.click': 'Click an element. Refuses elements matching an active denylist selector.',
  'browser.type': 'Type text into an element.',
  'browser.select': 'Select option values in a <select>.',
  'browser.press': 'Press a key.',
  'browser.snapshot': 'Screenshot + trimmed DOM + current URL; returns evidence IDs.',
  'browser.signals': 'Hard signals collected since the last call, each with an evidence ID.',
  'browser.wait_until': 'Wait (in the core, up to target.account_creation.populate_timeout_s) until a CSS selector is visible, reloading every reload_every_s if given. Returns whether it appeared, never page text.',
  'evidence.capture': 'Screenshot, last 30 s of console and network, DOM; returns evidence IDs.',
  'sink.messages': 'Messages captured for that test account since the job started.',
  'board.get_ticket': 'Read one ticket (read only).',
  'board.candidates': 'Candidate duplicate tickets for a finding (read only).',
  'repo.repro': "Run the ticket's stored repro against the target app (design addendum 27); returns present, gone or error, and its output.",
};

/** A tool's implementation. Throw ToolRefusal to refuse with a reason (still audited). */
export type ToolHandler = (args: Record<string, unknown>, claims: RoleClaims) => Promise<unknown> | unknown;

export class ToolRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/** Resolves the backends for one run (e.g. the browser session that belongs to runId). */
export type BackendResolver = (claims: RoleClaims) => Partial<Record<ToolName, ToolHandler>>;

export interface AuditEntry {
  actor: string; action: 'mcp.call' | 'mcp.forbidden' | 'mcp.refused' | 'mcp.error' | 'mcp.invalid_args';
  subject: string; detail: Record<string, unknown>;
}

export interface McpOptions {
  secret: string;
  backends: BackendResolver;
  audit: (e: AuditEntry) => void;
  /** Milestone each unbuilt tool lands in, for the `not_implemented` message. */
  pending?: Partial<Record<ToolName, string>>;
}

export interface ToolCallResult { isError: boolean; text: string }

/** The authorization and dispatch core, independent of the transport (unit-testable). */
export async function callTool(opts: McpOptions, claims: RoleClaims, wireName: string, rawArgs: unknown): Promise<ToolCallResult> {
  const actor = `job:${claims.jobId}`;
  const def = toolFromWire(wireName);
  const base = { role: claims.role, run: claims.runId };
  if (!def) {
    opts.audit({ actor, action: 'mcp.forbidden', subject: wireName, detail: { ...base, reason: 'unknown tool' } });
    return { isError: true, text: 'forbidden' };
  }
  const name = def.name as ToolName;
  if (!def.roles.includes(claims.role)) {
    opts.audit({ actor, action: 'mcp.forbidden', subject: name, detail: { ...base, args: rawArgs ?? null } });
    return { isError: true, text: 'forbidden' };
  }
  const parsed = TOOL_ARGS[name].safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const error = parsed.error.issues.map((i) => `${i.path.join('.') || '(args)'}: ${i.message}`).join('; ');
    opts.audit({ actor, action: 'mcp.invalid_args', subject: name, detail: { ...base, error } });
    return { isError: true, text: `invalid arguments: ${error}` };
  }
  const handler = opts.backends(claims)[name];
  if (!handler) {
    const when = opts.pending?.[name];
    opts.audit({ actor, action: 'mcp.error', subject: name, detail: { ...base, error: 'not_implemented' } });
    return { isError: true, text: when ? `not_implemented (lands in ${when})` : 'not_implemented' };
  }
  try {
    const out = await handler(parsed.data as Record<string, unknown>, claims);
    opts.audit({ actor, action: 'mcp.call', subject: name, detail: { ...base, args: parsed.data } });
    return { isError: false, text: typeof out === 'string' ? out : JSON.stringify(out) };
  } catch (e) {
    if (e instanceof ToolRefusal) {
      opts.audit({ actor, action: 'mcp.refused', subject: name, detail: { ...base, args: parsed.data, code: e.code, reason: e.message } });
      return { isError: true, text: `refused: ${e.code}: ${e.message}` };
    }
    const error = (e as Error).message ?? String(e);
    opts.audit({ actor, action: 'mcp.error', subject: name, detail: { ...base, args: parsed.data, error } });
    return { isError: true, text: `error: ${error}` };
  }
}

function buildServer(opts: McpOptions, claims: RoleClaims): Server {
  const server = new Server({ name: 'basset', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOLS.map((t) => ({
      name: wireToolName(t.name),
      description: DESCRIPTIONS[t.name as ToolName],
      inputSchema: z.toJSONSchema(TOOL_ARGS[t.name as ToolName]) as { type: 'object'; [k: string]: unknown },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const r = await callTool(opts, claims, req.params.name, req.params.arguments);
    return { content: [{ type: 'text', text: r.text }], isError: r.isError };
  });
  return server;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : undefined;
}

export interface RunningMcpServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

/**
 * Serves MCP over streamable HTTP (stateless: one server and transport per request) at
 * http://<host>:<port>/mcp. Requests without a valid role token get HTTP 401.
 */
export async function startMcpServer(opts: McpOptions & { host?: string; port?: number }): Promise<RunningMcpServer> {
  const http: HttpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (!req.url?.startsWith('/mcp')) { res.writeHead(404).end(); return; }
      const auth = req.headers.authorization ?? '';
      const claims = auth.startsWith('Bearer ') ? verifyRoleToken(opts.secret, auth.slice(7)) : null;
      if (!claims) {
        opts.audit({ actor: 'mcp', action: 'mcp.forbidden', subject: 'auth', detail: { reason: 'missing or invalid role token' } });
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      const server = buildServer(opts, claims);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { void transport.close(); void server.close(); });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, await readBody(req));
      } catch (e) {
        if (!res.headersSent) res.writeHead(400).end(JSON.stringify({ error: (e as Error).message }));
      }
    })();
  });
  await new Promise<void>((resolve) => http.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  const host = opts.host ?? '127.0.0.1';
  return {
    url: `http://${host}:${port}/mcp`,
    port,
    close: () => new Promise<void>((resolve) => { http.closeAllConnections(); http.close(() => resolve()); }),
  };
}

// ---------------------------------------------------------------------------------------------
// Probe (the scout's capability probe, technical design "Onboarding scout"): connects to a running
// server as a client with a role token and reports, per tool, whether it responds to that role
// (anything but `forbidden`) or is refused. No backend is needed: calls carry no valid arguments.

export interface McpProbe { listed: string[]; responds: string[]; forbidden: string[] }

export async function probeMcpServer(url: string, headers: Record<string, string>): Promise<McpProbe> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const c = new Client({ name: 'basset-probe', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  try {
    const listed = (await c.listTools()).tools.map((t) => t.name);
    const responds: string[] = []; const forbidden: string[] = [];
    for (const t of MCP_TOOLS) {
      const r = await c.callTool({ name: wireToolName(t.name), arguments: { __probe: true } });
      const text = ((r.content as { text?: string }[] | undefined)?.[0]?.text) ?? '';
      (r.isError && /^forbidden/i.test(text) ? forbidden : responds).push(t.name);
    }
    return { listed, responds, forbidden };
  } finally {
    await c.close();
  }
}
