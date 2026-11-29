// A stateful fake of the GitHub REST endpoints tracker-github and codehost-github use, serving the
// response shapes in fixtures/github/. People are simulated with human(): their label, comment,
// review and merge changes are attributed to their login, the plugin's to the token's own login
// (basset-bot). Branch refs live in a Map, or, with `gitDir`, in a real bare repository (so the core's
// git pushes and the fake's PRs agree). Like a repository ruleset, only basset/* refs may be created.
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const fx = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'github', name), 'utf8')) as Record<string, unknown>;
const USER = fx('user.json');
const ISSUE = fx('issue.json');
const EVENT = fx('event-labeled.json');
const COMMENT = fx('comment.json');
const PULL = fx('pull.json');
const REVIEW = fx('review.json');
const CHECK_RUN = fx('check-run.json');
const APP_TOKEN = fx('installation-token.json');

interface Issue { number: number; title: string; body: string; state: string; labels: string[] }
interface Event { at: string; actor: string; event: string; label: string; issue: number }
interface Comment { at: string; actor: string; body: string; issue: number }
interface Pull { number: number; title: string; body: string; head: string; base: string; draft: boolean; state: 'open' | 'closed';
  merged_at: string | null; merge_commit_sha?: string | null }
interface Review { pull: number; actor: string; state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED'; body: string }

export class FakeGithub {
  readonly repo: string;
  readonly issues = new Map<number, Issue>();
  readonly events: Event[] = [];
  readonly comments: Comment[] = [];
  readonly requests: { method: string; path: string; headers: Record<string, string>; body?: unknown }[] = [];
  readonly pulls = new Map<number, Pull>();
  readonly reviews: Review[] = [];
  /** Check runs by head sha. */
  readonly checkRuns = new Map<string, { name: string; status: string; conclusion: string | null }[]>();
  /** Required status checks on the default branch (a ruleset). */
  required: string[] = [];
  readonly #refs = new Map<string, string>();
  readonly gitDir: string | null;
  #clock = Date.now();

  constructor(repo = 'example-org/demo', opts: { gitDir?: string } = {}) { this.repo = repo; this.gitDir = opts.gitDir ?? null; }

  ref(name: string): string | null {
    if (this.gitDir) {
      try { return execFileSync('git', ['-C', this.gitDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { encoding: 'utf8' }).trim() || null; }
      catch { return null; }
    }
    return this.#refs.get(name) ?? null;
  }

  setRef(name: string, sha: string) {
    if (this.gitDir) execFileSync('git', ['-C', this.gitDir, 'update-ref', `refs/heads/${name}`, sha]);
    else this.#refs.set(name, sha);
  }

  /** Sets the required checks' result on the PR's current head (adds a required 'ci' check if none is configured). */
  setChecks(n: number, state: 'pending' | 'passed' | 'failed') {
    if (!this.required.length) this.required = ['ci'];
    const sha = this.ref(this.pulls.get(n)!.head)!;
    this.checkRuns.set(sha, this.required.map((name) => ({ name, status: state === 'pending' ? 'in_progress' : 'completed',
      conclusion: state === 'pending' ? null : state === 'passed' ? 'success' : 'failure' })));
  }

  #pullJson(p: Pull) {
    return { ...PULL, number: p.number, node_id: `PR_node_${p.number}`, title: p.title, body: p.body, state: p.state, draft: p.draft,
      merged: p.merged_at !== null, merged_at: p.merged_at, merge_commit_sha: p.merge_commit_sha ?? null,
      url: `https://api.github.com/repos/${this.repo}/pulls/${p.number}`, html_url: `https://github.com/${this.repo}/pull/${p.number}`,
      head: { ...(PULL.head as object), ref: p.head, sha: this.ref(p.head) }, base: { ...(PULL.base as object), ref: p.base, sha: this.ref(p.base) } };
  }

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
      review: (n: number, state: 'approved' | 'changes_requested' | 'commented', body: string) => {
        this.reviews.push({ pull: n, actor: login, body, state: ({ approved: 'APPROVED', changes_requested: 'CHANGES_REQUESTED', commented: 'COMMENTED' } as const)[state] });
      },
      /** Merges the PR as a fast-forward of its base (the merge commit is the head), as a rebase merge would. */
      merge: (n: number) => {
        const p = this.pulls.get(n)!;
        const head = this.ref(p.head);
        if (head) { this.setRef(p.base, head); p.merge_commit_sha = head; }
        p.merged_at = this.#now(); p.state = 'closed';
      },
    };
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    this.requests.push({ method, path: url.pathname + url.search, headers, ...(init?.body ? { body } : {}) });
    const p = url.pathname;
    // GitHub App: an RS256 JWT (three base64url parts) mints an installation token.
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
    if (mint && method === 'POST') {
      if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(headers.authorization ?? '')) return json({ message: 'A JSON web token could not be decoded' }, 401);
      return json({ ...APP_TOKEN, token: 'test-token', expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: body.permissions, repositories: (body.repositories as string[] ?? []).map((name) => ({ name })) }, 201);
    }
    if (headers.authorization !== 'Bearer test-token') return json({ message: 'Bad credentials' }, 401);
    const base = `/repos/${this.repo}`;
    const me = USER.login as string;
    if (method === 'POST' && p === '/graphql') {
      const m = /^PR_node_(\d+)$/.exec(String((body.variables as Record<string, unknown> | undefined)?.id ?? ''));
      const pr = m ? this.pulls.get(Number(m[1])) : undefined;
      if (!pr || !String(body.query).includes('markPullRequestReadyForReview')) return json({ data: null, errors: [{ message: 'Could not resolve to a node' }] });
      pr.draft = false;
      return json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
    }
    if (method === 'POST' && p === `${base}/git/refs`) {
      const ref = String(body.ref ?? '');
      const name = ref.replace(/^refs\/heads\//, '');
      if (!/^basset\//.test(name)) return json({ message: 'Repository rule violations found: cannot create ref' }, 422);
      if (this.ref(name)) return json({ message: 'Reference already exists' }, 422);
      this.setRef(name, String(body.sha));
      return json({ ref, object: { sha: body.sha, type: 'commit' } }, 201);
    }
    if (method === 'POST' && p === `${base}/pulls`) {
      if (!this.ref(String(body.head))) return json({ message: 'Validation Failed', errors: [{ field: 'head', code: 'invalid' }] }, 422);
      const pr: Pull = { number: this.pulls.size + this.issues.size + 1, title: String(body.title), body: String(body.body ?? ''),
        head: String(body.head), base: String(body.base), draft: body.draft === true, state: 'open', merged_at: null };
      this.pulls.set(pr.number, pr);
      return json(this.#pullJson(pr), 201);
    }
    const pull = new RegExp(`^${base}/pulls/(\\d+)(/reviews)?$`).exec(p);
    if (pull && method === 'GET') {
      const pr = this.pulls.get(Number(pull[1]));
      if (!pr) return json({ message: 'Not Found' }, 404);
      if (!pull[2]) return json(this.#pullJson(pr));
      const page = Number(url.searchParams.get('page') ?? 1); const per = Number(url.searchParams.get('per_page') ?? 30);
      return json(this.reviews.filter((r) => r.pull === pr.number).map((r, k) => ({ ...REVIEW, id: 5000000000 + k,
        user: { login: r.actor, id: 2000, type: 'User' }, state: r.state, body: r.body })).slice((page - 1) * per, page * per));
    }
    const rules = new RegExp(`^${base}/rules/branches/(.+)$`).exec(p);
    if (rules && method === 'GET') {
      return json(this.required.length ? [{ type: 'required_status_checks', ruleset_id: 1,
        parameters: { strict_required_status_checks_policy: false, required_status_checks: this.required.map((context) => ({ context })) } }] : []);
    }
    if (method === 'GET' && new RegExp(`^${base}/branches/.+/protection/required_status_checks$`).test(p)) return json({ message: 'Branch not protected' }, 404);
    const runs = new RegExp(`^${base}/commits/([0-9a-f]+)/check-runs$`).exec(p);
    if (runs && method === 'GET') {
      const list = this.checkRuns.get(runs[1]!) ?? [];
      return json({ total_count: list.length, check_runs: list.map((r, k) => ({ ...CHECK_RUN, id: 6000000000 + k, head_sha: runs[1], ...r })) });
    }
    if (method === 'GET' && p === '/user') return json(USER);
    if (method === 'POST' && p === `${base}/issues`) {
      const i: Issue = { number: this.issues.size + this.pulls.size + 1, title: String(body.title), body: String(body.body ?? ''), state: 'open', labels: [] };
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

/** Serves a fake on 127.0.0.1 (for code that goes through a real fetch, such as the core's plugin loader). */
export async function serveFake(gh: FakeGithub): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
      const r = await gh.fetch(`http://127.0.0.1${req.url}`, { method: req.method, headers, body });
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(await r.text());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function json(b: unknown, status = 200): Response {
  return new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
}
