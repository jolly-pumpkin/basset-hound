// tracker-github: mirrors the local board to GitHub Issues (technical design, "Plugin API": OSS
// plugins). One issue per ticket, found again by ticket id (kv, and a hidden marker in the body);
// the ticket's state is a label (<label_prefix><state>, e.g. basset:triage); closed for terminal
// states. pullChanges reports human moves (state labels added by anyone but the plugin's own
// account) and human comments; the core maps states through board.state_map and applies them
// through core/board. The plugin never changes ticket state itself.
import { z, type ExternalChange, type PluginContext, type TicketView, type Tracker } from '@basset/plugin-api';

export const trackerGithubOptions = z.strictObject({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'owner/name'),
  token: z.string().min(1),
  api_url: z.url().default('https://api.github.com'),
  label_prefix: z.string().default('basset:'),
  /** Label on every mirrored issue. */
  label: z.string().default('basset'),
});
export type TrackerGithubOptions = z.output<typeof trackerGithubOptions>;

const CLOSED_STATES = new Set(['merged', 'archived', 'wont_fix']);
const MAX_PAGES = 10;

interface GhIssue { number: number; html_url: string; state: string; labels: { name: string }[] }
interface GhEvent { event: string; created_at: string; actor: { login: string } | null; label?: { name: string }; issue?: { number: number } }
interface GhComment { body: string; created_at: string; user: { login: string } | null; issue_url: string }

export const marker = (ticketId: string) => `<!-- basset:ticket=${ticketId} -->`;

export class GithubTracker implements Tracker {
  readonly id = 'tracker-github';
  readonly #o: TrackerGithubOptions;
  readonly #ctx: PluginContext;
  #self: Promise<string> | null = null;

  constructor(o: TrackerGithubOptions, ctx: PluginContext) { this.#o = o; this.#ctx = ctx; }

  async #api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.#ctx.fetch(`${this.#o.api_url.replace(/\/+$/, '')}/${path}`, {
      method,
      headers: { authorization: `Bearer ${this.#o.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`tracker-github: ${method} ${path} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    return (res.status === 204 ? null : await res.json()) as T;
  }

  #repo(rest: string) { return `repos/${this.#o.repo}/${rest}`; }

  /** The token's own login: its label changes and comments are not human changes. */
  self(): Promise<string> {
    this.#self ??= this.#api<{ login: string }>('GET', 'user').then((u) => u.login);
    return this.#self;
  }

  async upsertTicket(t: TicketView): Promise<{ externalId: string; url: string }> {
    const stateLabel = `${this.#o.label_prefix}${t.state}`;
    const body = `${t.body}\n\n${t.url ? `Basset: ${t.url}\n\n` : ''}${marker(t.id)}`;
    const known = await this.#ctx.kv.get(`issue:${t.id}`);
    let issue: GhIssue;
    if (known) {
      const cur = await this.#api<GhIssue>('GET', this.#repo(`issues/${known}`));
      const keep = cur.labels.map((l) => l.name).filter((n) => !n.startsWith(this.#o.label_prefix) && n !== this.#o.label);
      issue = await this.#api<GhIssue>('PATCH', this.#repo(`issues/${known}`), {
        title: t.title, body, labels: [this.#o.label, stateLabel, ...keep], state: CLOSED_STATES.has(t.state) ? 'closed' : 'open' });
    } else {
      issue = await this.#api<GhIssue>('POST', this.#repo('issues'), { title: t.title, body, labels: [this.#o.label, stateLabel] });
      if (CLOSED_STATES.has(t.state)) issue = await this.#api<GhIssue>('PATCH', this.#repo(`issues/${issue.number}`), { state: 'closed' });
      await this.#ctx.kv.set(`issue:${t.id}`, String(issue.number));
      await this.#ctx.kv.set(`ticket:${issue.number}`, t.id);
    }
    return { externalId: String(issue.number), url: issue.html_url };
  }

  async pullChanges(since: Date): Promise<ExternalChange[]> {
    const me = await this.self();
    const out: ExternalChange[] = [];
    const sinceMs = since.getTime();
    // Repository issue events, newest first: state labels a human added.
    for (let page = 1; page <= MAX_PAGES; page++) {
      const events = await this.#api<GhEvent[]>('GET', this.#repo(`issues/events?per_page=100&page=${page}`));
      for (const e of events) {
        if (Date.parse(e.created_at) < sinceMs) continue;
        if (e.event !== 'labeled' || !e.label?.name.startsWith(this.#o.label_prefix) || !e.issue || !e.actor || e.actor.login === me) continue;
        const ticketId = await this.#ctx.kv.get(`ticket:${e.issue.number}`);
        if (!ticketId) continue;
        out.push({ kind: 'state', ticketId, externalState: e.label.name.slice(this.#o.label_prefix.length), actor: `human:${e.actor.login}`, at: e.created_at });
      }
      if (events.length < 100 || events.some((e) => Date.parse(e.created_at) < sinceMs)) break;
    }
    // Comments by people (the API returns comments updated since `since`, oldest first).
    for (let page = 1; page <= MAX_PAGES; page++) {
      const comments = await this.#api<GhComment[]>('GET', this.#repo(`issues/comments?since=${encodeURIComponent(since.toISOString())}&per_page=100&page=${page}`));
      for (const c of comments) {
        if (!c.user || c.user.login === me || Date.parse(c.created_at) < sinceMs) continue;
        const n = /\/issues\/(\d+)$/.exec(c.issue_url)?.[1];
        const ticketId = n ? await this.#ctx.kv.get(`ticket:${n}`) : null;
        if (!ticketId) continue;
        out.push({ kind: 'comment', ticketId, body: c.body, actor: `human:${c.user.login}`, at: c.created_at });
      }
      if (comments.length < 100) break;
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }

  async comment(externalId: string, body: string): Promise<void> {
    await this.#api('POST', this.#repo(`issues/${externalId}/comments`), { body });
  }
}

export function createGithubTracker(o: TrackerGithubOptions, ctx: PluginContext): GithubTracker {
  return new GithubTracker(o, ctx);
}
