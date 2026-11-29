// codehost-github against the GitHub REST fixture, through the CodeHost contract suite, plus the
// two auth modes (design addendum 22).
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PluginContext } from '@basset/plugin-api';
import { describeCodeHostContract } from '@basset/plugin-api/testing';
import { APP_TOKEN_PERMISSIONS, GithubCodeHost, appJwt, codehostGithubOptions } from '../src/index.ts';
import { FakeGithub } from './github-fake.ts';

function ctxFor(gh: FakeGithub): PluginContext {
  const kv = new Map<string, string>();
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    fetch: gh.fetch,
    kv: { get: async (k) => kv.get(k) ?? null, set: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
    deployment: 'test', baseDir: '.',
  };
}

const BASE_SHA = 'a'.repeat(40);

describeCodeHostContract('codehost-github', async () => {
  const gh = new FakeGithub();
  gh.setRef('main', BASE_SHA);
  const host = new GithubCodeHost(codehostGithubOptions.parse({ repo: 'example-org/demo', token: 'test-token' }), ctxFor(gh));
  let n = 0;
  return {
    host, repo: 'example-org/demo', base: 'main', baseSha: BASE_SHA,
    pushCommit: async (branch) => { const sha = (++n).toString(16).padStart(40, 'b'); gh.setRef(branch, sha); return sha; },
    humanReview: async (num, state, body, login) => gh.human(login).review(num, state, body),
    setChecks: async (num, state) => gh.setChecks(num, state),
    merge: async (num) => gh.human('maintainer').merge(num),
    comments: async (num) => gh.comments.filter((c) => c.issue === num).map((c) => c.body),
  };
});

describe('codehost-github', () => {
  it('needs exactly one of token and app', () => {
    expect(() => codehostGithubOptions.parse({ repo: 'example-org/demo' })).toThrow(/exactly one/);
    expect(() => codehostGithubOptions.parse({ repo: 'example-org/demo', token: 't', app: { app_id: 1, private_key: 'k', installation_id: 2 } })).toThrow(/exactly one/);
  });

  it('App mode mints a per-instance installation token for the one repo with contents and pull_requests write only', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const gh = new FakeGithub();
    gh.setRef('main', BASE_SHA);
    const host = new GithubCodeHost(codehostGithubOptions.parse({ repo: 'example-org/demo', app: { app_id: 42, private_key: pem, installation_id: 7 } }), ctxFor(gh));
    await host.createBranch('example-org/demo', 'basset/T1-x', BASE_SHA);
    await host.openDraftPr({ repo: 'example-org/demo', branch: 'basset/T1-x', base: 'main', title: 't', body: 'b' });
    const mints = gh.requests.filter((r) => r.path === '/app/installations/7/access_tokens');
    expect(mints).toHaveLength(1);                                   // cached for the instance
    expect(mints[0]!.body).toEqual({ repositories: ['demo'], permissions: APP_TOKEN_PERMISSIONS });
    expect(APP_TOKEN_PERMISSIONS).toEqual({ contents: 'write', pull_requests: 'write' });
    // The JWT is RS256, signed with the App key, issued to the App id, valid at most 10 minutes.
    const jwt = mints[0]!.headers.authorization!.replace('Bearer ', '');
    const [h, b, s] = jwt.split('.');
    expect(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, Buffer.from(s!, 'base64url'))).toBe(true);
    const claims = JSON.parse(Buffer.from(b!, 'base64url').toString()) as { iss: string; iat: number; exp: number };
    expect(claims.iss).toBe('42');
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(gh.requests.filter((r) => r.path.startsWith('/repos/')).every((r) => r.headers.authorization === 'Bearer test-token')).toBe(true);
    expect((await host.gitRemote('example-org/demo'))).toEqual({ url: 'https://github.com/example-org/demo.git', username: 'x-access-token', password: 'test-token' });
    expect(appJwt(1, pem).split('.')).toHaveLength(3);
  });

  it('PAT mode uses the token as is; a local git_url needs no credentials; other repos are refused', async () => {
    const gh = new FakeGithub();
    const host = new GithubCodeHost(codehostGithubOptions.parse({ repo: 'example-org/demo', token: 'test-token', git_url: '/tmp/origin.git' }), ctxFor(gh));
    expect(await host.token()).toBe('test-token');
    expect(await host.gitRemote('example-org/demo')).toEqual({ url: '/tmp/origin.git', username: null, password: null });
    await expect(host.comment('example-org/other', 1, 'x')).rejects.toThrow(/refusing example-org\/other/);
  });

  it('checks: no required checks counts as passed; a missing required run is pending', async () => {
    const gh = new FakeGithub();
    gh.setRef('main', BASE_SHA);
    const host = new GithubCodeHost(codehostGithubOptions.parse({ repo: 'example-org/demo', token: 'test-token' }), ctxFor(gh));
    await host.createBranch('example-org/demo', 'basset/T2-y', BASE_SHA);
    const pr = await host.openDraftPr({ repo: 'example-org/demo', branch: 'basset/T2-y', base: 'main', title: 't', body: 'b' });
    expect((await host.getStatus('example-org/demo', pr.number)).checks).toBe('passed');
    gh.required = ['ci', 'lint'];
    expect((await host.getStatus('example-org/demo', pr.number)).checks).toBe('pending');
  });
});
