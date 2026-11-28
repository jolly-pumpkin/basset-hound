// tracker-github against the GitHub REST fixture (technical design, "Testing strategy": GitHub
// plugins against a recorded HTTP fixture), through the Tracker contract suite.
import { describe, expect, it } from 'vitest';
import type { PluginContext } from '@basset/plugin-api';
import { describeTrackerContract } from '@basset/plugin-api/testing';
import { GithubTracker, trackerGithubOptions } from '../src/index.ts';
import { FakeGithub } from './github-fake.ts';

function setup() {
  const gh = new FakeGithub();
  const kv = new Map<string, string>();
  const ctx: PluginContext = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    fetch: gh.fetch,
    kv: { get: async (k) => kv.get(k) ?? null, set: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
    deployment: 'test', baseDir: '.',
  };
  const opts = trackerGithubOptions.parse({ repo: 'example-org/demo', token: 'test-token' });
  return { gh, kv, tracker: new GithubTracker(opts, ctx), opts };
}

describeTrackerContract('tracker-github', async () => {
  const { gh, tracker, opts } = setup();
  return {
    tracker,
    stateMap: {},                    // label names are basset:<state>, so the default (empty) map applies
    approveState: 'ready_to_fix',
    humanMove: async (externalId, state, login) => gh.human(login).setStateLabel(Number(externalId), `${opts.label_prefix}${state}`, opts.label_prefix),
    humanComment: async (externalId, body, login) => gh.human(login).comment(Number(externalId), body),
    comments: async (externalId) => gh.comments.filter((c) => c.issue === Number(externalId)).map((c) => c.body),
  };
});

describe('tracker-github', () => {
  it('labels show the state, terminal states close the issue, a hidden marker names the ticket, people\'s labels are kept', async () => {
    const { gh, tracker } = setup();
    const { externalId, url } = await tracker.upsertTicket({ id: 'T1', title: 'Dead link on /help', state: 'triage', severity: 'minor',
      surface: 'ui', route: '/help', url: null, body: 'HEAD /docs/start -> 404' });
    expect(url).toBe('https://github.com/example-org/demo/issues/1');
    const issue = gh.issues.get(Number(externalId))!;
    expect(issue.labels).toEqual(['basset', 'basset:triage']);
    expect(issue.body).toContain('<!-- basset:ticket=T1 -->');
    issue.labels.push('p1');                                   // a person's own label
    await tracker.upsertTicket({ id: 'T1', title: 'Dead link on /help', state: 'wont_fix', severity: 'minor', surface: 'ui', route: '/help', url: null, body: 'x' });
    expect(issue).toMatchObject({ state: 'closed', labels: ['basset', 'basset:wont_fix', 'p1'] });
    expect(gh.requests.every((r) => r.headers['x-github-api-version'] === '2022-11-28' && r.headers.accept === 'application/vnd.github+json')).toBe(true);
  });

  it('API errors surface with the status', async () => {
    const gh = new FakeGithub();
    const bad = new GithubTracker(trackerGithubOptions.parse({ repo: 'example-org/demo', token: 'wrong' }), {
      logger: { debug() {}, info() {}, warn() {}, error() {} }, fetch: gh.fetch,
      kv: { get: async () => null, set: async () => {}, delete: async () => {} }, deployment: 't', baseDir: '.' });
    await expect(bad.pullChanges(new Date())).rejects.toThrow(/401/);
  });
});
