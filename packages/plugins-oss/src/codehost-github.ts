// codehost-github: draft PRs on GitHub for the fixer (technical design, "Plugin API": OSS plugins;
// "Security and sandboxing": code-host access; design addenda 22 and 23).
//
// Auth, two modes:
//   app    (preferred) a GitHub App installed on the target repo. A fresh installation token is
//          minted per job, limited to the one repository and to contents + pull_requests write
//          (GitHub caps it at one hour). main's branch protection (human review, passing CI) is
//          what limits writes; the App never needs merge permission.
//   token  a fine-grained personal access token (v1 fallback). It is long-lived; doctor warns.
// In both modes this plugin refuses any branch outside basset/*, and the core checks it again
// before every push. The token is used only on the Basset host: the core clones and pushes with
// gitRemote(); nothing here enters an agent container.
import { createSign } from 'node:crypto';
import {
  BASSET_BRANCH, z, type CodeHost, type CodeHostGit, type PluginContext, type PrDraft, type PrStatus,
} from '@basset/plugin-api';

export const codehostGithubOptions = z.strictObject({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'owner/name'),
  api_url: z.url().default('https://api.github.com'),
  /** Fine-grained PAT (v1 fallback). Exactly one of token and app. */
  token: z.string().min(1).nullable().default(null),
  app: z.strictObject({
    app_id: z.union([z.string().min(1), z.number().int().positive()]),
    private_key: z.string().min(1),                       // PEM, from ${ENV}
    installation_id: z.union([z.string().min(1), z.number().int().positive()]),
  }).nullable().default(null),
  /** Git remote to clone and push; default https://<host>/<repo>.git derived from api_url. */
  git_url: z.string().min(1).nullable().default(null),
}).refine((o) => (o.token === null) !== (o.app === null), { message: 'set exactly one of token or app' });
export type CodehostGithubOptions = z.output<typeof codehostGithubOptions>;

/** The permissions an installation token is minted with: push basset/* branches and open PRs. */
export const APP_TOKEN_PERMISSIONS = { contents: 'write', pull_requests: 'write' } as const;

interface GhPull {
  number: number; html_url: string; node_id: string; state: 'open' | 'closed'; draft: boolean; merged: boolean;
  merged_at: string | null; merge_commit_sha?: string | null; head: { ref: string; sha: string }; base: { ref: string };
}
interface GhReview { user: { login: string } | null; state: string; body: string | null }
interface GhCheckRun { name: string; status: string; conclusion: string | null }

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** An RS256 JWT for the GitHub App (valid 9 minutes, issued 60 s in the past for clock drift). */
export function appJwt(appId: string | number, privateKeyPem: string, nowMs = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKeyPem);
  return `${head}.${body}.${b64url(sig)}`;
}

function webHost(apiUrl: string): string {
  const u = new URL(apiUrl);
  if (u.hostname === 'api.github.com') return 'https://github.com';
  return `${u.protocol}//${u.host}`;                         // GitHub Enterprise Server: https://host/api/v3
}

function graphqlUrl(apiUrl: string): string {
  const a = apiUrl.replace(/\/+$/, '');
  return a.endsWith('/api/v3') ? `${a.slice(0, -'/v3'.length)}/graphql` : `${a}/graphql`;
}

const OK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

export class GithubCodeHost implements CodeHost, CodeHostGit {
  readonly id = 'codehost-github';
  readonly #o: CodehostGithubOptions;
  readonly #ctx: PluginContext;
  #minted: { token: string; expiresAt: number } | null = null;

  constructor(o: CodehostGithubOptions, ctx: PluginContext) { this.#o = o; this.#ctx = ctx; }

  /** The token for API and git calls: the PAT, or an installation token minted (and cached) per instance. */
  async token(): Promise<string> {
    if (this.#o.token) return this.#o.token;
    if (this.#minted && this.#minted.expiresAt - Date.now() > 5 * 60_000) return this.#minted.token;
    const app = this.#o.app!;
    const res = await this.#ctx.fetch(`${this.#base()}/app/installations/${app.installation_id}/access_tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${appJwt(app.app_id, app.private_key)}`, accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28', 'content-type': 'application/json' },
      body: JSON.stringify({ repositories: [this.#o.repo.split('/')[1]], permissions: APP_TOKEN_PERMISSIONS }),
    });
    if (!res.ok) throw new Error(`codehost-github: minting an installation token -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    const t = await res.json() as { token: string; expires_at: string };
    this.#minted = { token: t.token, expiresAt: Date.parse(t.expires_at) };
    return t.token;
  }

  #base() { return this.#o.api_url.replace(/\/+$/, ''); }

  async #api<T>(method: string, path: string, body?: unknown, allow404 = false): Promise<T | null> {
    const res = await this.#ctx.fetch(path.startsWith('http') ? path : `${this.#base()}/${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.token()}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (allow404 && (res.status === 404 || res.status === 403)) return null;
    if (!res.ok) throw new Error(`codehost-github: ${method} ${path.replace(/^https?:\/\/[^/]+/, '')} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    return (res.status === 204 ? null : await res.json()) as T;
  }

  #checkRepo(repo: string) {
    if (repo !== this.#o.repo) throw new Error(`codehost-github: configured for ${this.#o.repo}, refusing ${repo}`);
  }

  static assertBranch(name: string) {
    if (!BASSET_BRANCH.test(name)) throw new Error(`codehost-github: refusing branch '${name}': Basset only writes basset/* branches`);
  }

  async createBranch(repo: string, name: string, fromSha: string): Promise<void> {
    this.#checkRepo(repo);
    GithubCodeHost.assertBranch(name);
    await this.#api('POST', `repos/${repo}/git/refs`, { ref: `refs/heads/${name}`, sha: fromSha });
  }

  async openDraftPr(p: PrDraft): Promise<{ number: number; url: string }> {
    this.#checkRepo(p.repo);
    GithubCodeHost.assertBranch(p.branch);
    const pr = await this.#api<GhPull>('POST', `repos/${p.repo}/pulls`, { title: p.title, body: p.body, head: p.branch, base: p.base, draft: true });
    return { number: pr!.number, url: pr!.html_url };
  }

  async markReady(repo: string, number: number): Promise<void> {
    this.#checkRepo(repo);
    const pr = await this.#api<GhPull>('GET', `repos/${repo}/pulls/${number}`);
    if (!pr!.draft) return;
    // REST has no endpoint for this; GraphQL's markPullRequestReadyForReview is the documented way.
    const out = await this.#api<{ errors?: { message: string }[] }>('POST', graphqlUrl(this.#o.api_url), {
      query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }',
      variables: { id: pr!.node_id },
    });
    if (out?.errors?.length) throw new Error(`codehost-github: markReady #${number}: ${out.errors.map((e) => e.message).join('; ')}`);
  }

  async comment(repo: string, number: number, body: string): Promise<void> {
    this.#checkRepo(repo);
    await this.#api('POST', `repos/${repo}/issues/${number}/comments`, { body });
  }

  /** Required status check names for a branch: rulesets plus classic branch protection (either may be unreadable). */
  async requiredChecks(repo: string, branch: string): Promise<string[]> {
    const names = new Set<string>();
    const rules = await this.#api<{ type: string; parameters?: { required_status_checks?: { context: string }[] } }[]>(
      'GET', `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`, undefined, true);
    for (const r of rules ?? []) if (r.type === 'required_status_checks') for (const c of r.parameters?.required_status_checks ?? []) names.add(c.context);
    const prot = await this.#api<{ contexts?: string[]; checks?: { context: string }[] }>(
      'GET', `repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`, undefined, true);
    for (const c of prot?.contexts ?? []) names.add(c);
    for (const c of prot?.checks ?? []) names.add(c.context);
    return [...names];
  }

  async getStatus(repo: string, number: number): Promise<PrStatus> {
    this.#checkRepo(repo);
    const pr = (await this.#api<GhPull>('GET', `repos/${repo}/pulls/${number}`))!;
    const reviews: PrStatus['reviews'] = [];
    for (let page = 1; page <= 10; page++) {
      const list = (await this.#api<GhReview[]>('GET', `repos/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`))!;
      for (const r of list) {
        const state = ({ APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested', COMMENTED: 'commented' } as const)[r.state as 'APPROVED'];
        if (state) reviews.push({ state, author: r.user?.login ?? 'ghost', body: r.body ?? '' });
      }
      if (list.length < 100) break;
    }
    // Required checks only: none required counts as passed (design addendum 24).
    const required = await this.requiredChecks(repo, pr.base.ref);
    let checks: PrStatus['checks'] = 'passed';
    if (required.length) {
      const runs = (await this.#api<{ check_runs: GhCheckRun[] }>('GET', `repos/${repo}/commits/${pr.head.sha}/check-runs?per_page=100`))!.check_runs;
      for (const name of required) {
        const run = runs.find((r) => r.name === name);
        if (!run || run.status !== 'completed') { checks = checks === 'failed' ? 'failed' : 'pending'; continue; }
        if (!OK_CONCLUSIONS.has(run.conclusion ?? '')) checks = 'failed';
      }
    }
    return { state: pr.merged ? 'merged' : pr.state, draft: pr.draft, checks, reviews, mergedAt: pr.merged_at,
      mergeSha: pr.merged ? pr.merge_commit_sha ?? null : null };
  }

  async gitRemote(repo: string): Promise<{ url: string; username: string | null; password: string | null }> {
    this.#checkRepo(repo);
    const url = this.#o.git_url ?? `${webHost(this.#o.api_url)}/${repo}.git`;
    if (!/^https?:\/\//.test(url)) return { url, username: null, password: null };   // a local path (tests)
    return { url, username: 'x-access-token', password: await this.token() };
  }
}

export function createGithubCodeHost(o: CodehostGithubOptions, ctx: PluginContext): GithubCodeHost {
  return new GithubCodeHost(o, ctx);
}
