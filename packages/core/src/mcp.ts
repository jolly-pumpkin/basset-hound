// The core's side of Basset's MCP server: one server per process, started on first use, with
// per-run tool backends (the browser session that belongs to a run, and so on). Every tool call
// is written to audit_log. Board reads are served for every run.
import type { McpServerConfig, Role } from '@basset/plugin-api';
import {
  mintRoleToken, newTokenSecret, startMcpServer, type RunningMcpServer, type ToolHandler, type ToolName,
} from '@basset/mcp-server';
import { pickCandidates } from './classify/candidates.ts';
import type { Db } from './db/index.ts';

export type RunHandlers = Partial<Record<ToolName, ToolHandler>>;

/** Milestones for tools whose backends are not built yet. */
export const PENDING_TOOLS: Partial<Record<ToolName, string>> = {
  'sink.messages': 'M5', 'repo.repro': 'M6',
};

export interface McpHubOptions {
  /** Address to listen on (127.0.0.1, or the docker0 gateway when agents run in sandboxes). */
  host?: string;
  /** Resolves the listen address lazily (the docker0 gateway is only known once Docker answers). */
  resolveHost?: () => Promise<string>;
  /** Host name agents use to reach it (host.docker.internal inside sandboxes). */
  publicHost?: string;
  port?: number;
}

export class McpHub {
  readonly secret = newTokenSecret();
  readonly #db: Db;
  readonly #opts: McpHubOptions;
  readonly #runs = new Map<string, RunHandlers>();
  #server: Promise<RunningMcpServer> | null = null;

  constructor(db: Db, opts: McpHubOptions = {}) { this.#db = db; this.#opts = opts; }

  #boardHandlers(): RunHandlers {
    return {
      'board.get_ticket': (args) => {
        const t = this.#db.repos.tickets.get(String(args.id));
        if (!t) throw new Error(`no ticket ${String(args.id)}`);
        return { id: t.id, title: t.title, state: t.state, severity: t.severity, surface: t.surface, route_id: t.route_id };
      },
      // The same code-picked candidates classify compares (read only).
      'board.candidates': (args) => {
        const f = this.#db.repos.findings.get(String(args.finding_id));
        if (!f) throw new Error(`no finding ${String(args.finding_id)}`);
        return pickCandidates(this.#db, f).map((c) => ({ id: c.ticket.id, title: c.ticket.title, state: c.ticket.state,
          severity: c.ticket.severity, surface: c.ticket.surface, route: c.route, kind: c.finding.kind, observed: c.finding.observed }));
      },
    };
  }

  start(): Promise<RunningMcpServer> {
    this.#server ??= (async () => startMcpServer({
      secret: this.secret,
      host: this.#opts.resolveHost ? await this.#opts.resolveHost() : this.#opts.host ?? '127.0.0.1',
      port: this.#opts.port ?? 0,
      pending: PENDING_TOOLS,
      audit: (e) => this.#db.repos.audit.insert({ actor: e.actor, action: e.action, subject: e.subject, detail: e.detail }),
      backends: (claims) => ({ ...this.#boardHandlers(), ...(this.#runs.get(claims.runId) ?? {}) }),
    }))();
    return this.#server;
  }

  /** host:port agents dial (for the sandbox egress allowlist), once started. */
  async publicHostPort(): Promise<string> {
    const s = await this.start();
    return `${this.#opts.publicHost ?? new URL(s.url).hostname}:${s.port}`;
  }

  /** Registers a run's backends and returns the MCP server entry for its JobSpec. */
  async attach(run: { runId: string; jobId: string; role: Role }, handlers: RunHandlers = {}): Promise<McpServerConfig> {
    this.#runs.set(run.runId, handlers);
    const token = mintRoleToken(this.secret, { role: run.role, jobId: run.jobId, runId: run.runId });
    return { name: 'basset', url: `http://${await this.publicHostPort()}/mcp`, headers: { Authorization: `Bearer ${token}` } };
  }

  detach(runId: string): void { this.#runs.delete(runId); }

  async close(): Promise<void> {
    if (this.#server) await (await this.#server).close();
    this.#server = null;
  }
}
