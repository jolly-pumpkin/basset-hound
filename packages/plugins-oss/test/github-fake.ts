// A stateful fake of the GitHub REST endpoints tracker-github uses, serving the response shapes in
// fixtures/github/. People are simulated with human(): their label and comment changes are
// attributed to their login, the plugin's to the token's own login (basset-bot).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const fx = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'github', name), 'utf8')) as Record<string, unknown>;
const USER = fx('user.json');
const ISSUE = fx('issue.json');
const EVENT = fx('event-labeled.json');
const COMMENT = fx('comment.json');

interface Issue { number: number; title: string; body: string; state: string; labels: string[] }
interface Event { at: string; actor: string; event: string; label: string; issue: number }
interface Comment { at: string; actor: string; body: string; issue: number }

export class FakeGithub {
  readonly repo: string;
  readonly issues = new Map<number, Issue>();
  readonly events: Event[] = [];
  readonly comments: Comment[] = [];
  readonly requests: { method: string; path: string; headers: Record<string, string> }[] = [];
  #clock = Date.now();

  constructor(repo = 'example-org/demo') { this.repo = repo; }

  #now(): string { this.#clock += 1000; return new Date(Math.max(this.#clock, Date.now())).toISOString(); }

  #issueJson(i: Issue) {
    return { ...ISSUE, number: i.number, title: i.title, body: i.body, state: i.state,
      url: `https://api.github.com/repos/${this.repo}/issues/${i.number}`, html_url: `https://github.com/${this.repo}/issues/${i.number}`,
      labels: i.labels.map((name) => ({ name, color: 'ededed' })) };
  }

  #setLabels(i: Issue, labels: string[], actor: string) {
    for (const l of labels) if (!i.labels.includes(l)) this.events.push({ at: this.#now(), actor, event: 'labeled', label: l, issue: i.number });
    for (const l of i.labels) if (!labels.includes(l)) this.events.push({ at: this.#now(), actor, event: 'unlabeled', label: l, issue: i.number });
    i.labels = [...labels];
  }

  /** A person moves the issue to a state label (removing other state labels, as a board UI does). */
  human(login: string) {
    return {
      setStateLabel: (n: number, label: string, prefix: string) => {
        const i = this.issues.get(n)!;
        this.#setLabels(i, [...i.labels.filter((l) => !l.startsWith(prefix)), label], login);
      },
      comment: (n: number, body: string) => { this.comments.push({ at: this.#now(), actor: login, body, issue: n }); },
    };
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    this.requests.push({ method, path: url.pathname + url.search, headers });
    if (headers.authorization !== 'Bearer test-token') return json({ message: 'Bad credentials' }, 401);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const base = `/repos/${this.repo}`;
    const p = url.pathname;
    const me = USER.login as string;
    if (method === 'GET' && p === '/user') return json(USER);
    if (method === 'POST' && p === `${base}/issues`) {
      const i: Issue = { number: this.issues.size + 1, title: String(body.title), body: String(body.body ?? ''), state: 'open', labels: [] };
      this.issues.set(i.number, i);
      this.#setLabels(i, (body.labels as string[]) ?? [], me);
      return json(this.#issueJson(i), 201);
    }
    const one = new RegExp(`^${base}/issues/(\\d+)$`).exec(p);
    if (one) {
      const i = this.issues.get(Number(one[1]));
      if (!i) return json({ message: 'Not Found' }, 404);
      if (method === 'GET') return json(this.#issueJson(i));
      if (method === 'PATCH') {
        if (body.title !== undefined) i.title = String(body.title);
        if (body.body !== undefined) i.body = String(body.body);
        if (body.state !== undefined) i.state = String(body.state);
        if (body.labels !== undefined) this.#setLabels(i, body.labels as string[], me);
        return json(this.#issueJson(i));
      }
    }
    if (method === 'GET' && p === `${base}/issues/events`) {
      const page = Number(url.searchParams.get('page') ?? 1); const per = Number(url.searchParams.get('per_page') ?? 30);
      const all = [...this.events].reverse().map((e, k) => ({ ...EVENT, id: 3000000000 + k, actor: { login: e.actor, id: 2000, type: 'User' },
        event: e.event, created_at: e.at, label: { name: e.label, color: 'ededed' },
        issue: { ...(EVENT.issue as object), number: e.issue, html_url: `https://github.com/${this.repo}/issues/${e.issue}` } }));
      return json(all.slice((page - 1) * per, page * per));
    }
    if (method === 'GET' && p === `${base}/issues/comments`) {
      const since = url.searchParams.get('since');
      const list = this.comments.filter((c) => !since || c.at >= since).map((c, k) => ({ ...COMMENT, id: 4000000000 + k, body: c.body,
        user: { login: c.actor, id: 2000, type: 'User' }, created_at: c.at, updated_at: c.at,
        issue_url: `https://api.github.com/repos/${this.repo}/issues/${c.issue}` }));
      const page = Number(url.searchParams.get('page') ?? 1); const per = Number(url.searchParams.get('per_page') ?? 30);
      return json(list.slice((page - 1) * per, page * per));
    }
    const cm = new RegExp(`^${base}/issues/(\\d+)/comments$`).exec(p);
    if (cm && method === 'POST') {
      this.comments.push({ at: this.#now(), actor: me, body: String(body.body), issue: Number(cm[1]) });
      return json({ ...COMMENT, body: body.body }, 201);
    }
    return json({ message: `fake: no route for ${method} ${p}` }, 404);
  }) as typeof fetch;
}

function json(b: unknown, status = 200): Response {
  return new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
}
