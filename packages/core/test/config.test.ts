import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { assertSafeTarget, ConfigError, configJsonSchema, findLiteralSecrets, loadConfig, parseConfig } from '../src/index.ts';
import { minimalRaw, testConfig, testEnv, tmpDir } from './helpers.ts';

describe('config', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('fills defaults from the design', () => {
    const c = testConfig();
    expect(c.crawl.replays).toBe(3);
    expect(c.crawl.triage_min_label).toBe('confirmed');
    expect(c.review_pr.enabled).toBe(false);
    expect(c.limits.evidence_retention_days).toBe(30);
    expect(c.schedule.queue_poll_s).toBe(30);
    expect(c.concurrency['crawl.ui']).toBe(2);
    expect(c.target.accounts[0]!.password).toBe(testEnv.T_PASS);
  });

  it('M6: review_pr off, repo scout off and refused when turned on, setup egress limited to the registry', () => {
    const c = testConfig();
    expect(c.review_pr.enabled).toBe(false);
    expect(c.scout.repo_scout).toBe(false);
    expect(c.sandbox.registry_hosts).toEqual(['registry.npmjs.org:443']);
    expect(() => parseConfig({ ...minimalRaw(), scout: { repo_scout: true } }, testEnv)).toThrow(/needs the scout/);
  });

  it('rejects unknown keys at any depth', () => {
    const raw = minimalRaw() as Record<string, any>;
    raw.surprise = true;
    raw.target.nope = 1;
    try {
      parseConfig(raw, testEnv);
      throw new Error('expected failure');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).exitCode).toBe(2);
      expect((e as ConfigError).issues.join('\n')).toMatch(/'surprise'/);
      expect((e as ConfigError).issues.join('\n')).toMatch(/target: unknown key\(s\) 'nope'/);
    }
  });

  it('rejects literal secrets in secret-looking keys', () => {
    const raw = minimalRaw() as Record<string, any>;
    raw.target.accounts[0].password = 'hunter2';
    raw.code_host = { plugin: 'codehost-github', options: { token: 'ghp_literal' } };
    raw.board = { tracker_options: { api_key: 'abc' } };
    expect(findLiteralSecrets(raw).sort()).toEqual(
      ['board.tracker_options.api_key', 'code_host.options.token', 'target.accounts.0.password']);
    expect(() => parseConfig(raw, testEnv)).toThrow(/Secrets must be \$\{ENV\} references/);
  });

  it('refuses unset environment variables', () => {
    expect(() => parseConfig(minimalRaw(), {})).toThrow(/T_PASS[\s\S]*|T_USER/);
  });

  it('loads YAML from disk and resolves db relative to the config file', () => {
    const { dir, cleanup } = tmpDir(); cleanups.push(cleanup);
    const path = join(dir, 'basset.yaml');
    writeFileSync(path, stringify(minimalRaw()));
    const loaded = loadConfig(path, testEnv);
    expect(loaded.config.db).toBe(join(dir, 'basset.db'));
    expect(loaded.secrets).toContain(testEnv.T_PASS);
  });

  it('exports a JSON Schema with strict objects', () => {
    const s = configJsonSchema() as { type: string; properties: Record<string, unknown>; additionalProperties: boolean; required: string[] };
    expect(s.type).toBe('object');
    expect(s.additionalProperties).toBe(false);
    expect(s.required).toEqual(expect.arrayContaining(['version', 'name', 'target']));
    expect(Object.keys(s.properties)).toEqual(expect.arrayContaining(['crawl', 'harness', 'schedule', 'limits']));
  });

  it('refuses production hosts unless allow_production', () => {
    expect(() => assertSafeTarget(testConfig({ production_hosts: ['localhost'] }))).toThrow(/production_hosts/);
    expect(() => assertSafeTarget(testConfig({ production_hosts: ['localhost'], allow_production: true }))).not.toThrow();
    expect(() => assertSafeTarget(testConfig())).not.toThrow();
  });
});
