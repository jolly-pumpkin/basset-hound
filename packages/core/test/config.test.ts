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

  it('M6: review_pr off, repo scout off by default, setup egress limited to the registry', () => {
    const c = testConfig();
    expect(c.review_pr.enabled).toBe(false);
    expect(c.scout.repo_scout).toBe(false);
    expect(c.sandbox.registry_hosts).toEqual(['registry.npmjs.org:443']);
    // The scout is built (design addenda 15 and 20 resolved): turning the repo scout on is allowed.
    expect(parseConfig({ ...minimalRaw(), scout: { repo_scout: true } }, testEnv).config.scout.repo_scout).toBe(true);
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

  it('only refuses unset variables in sections that are in use; others become warnings', () => {
    const codeHost = { plugin: 'codehost-github', options: { repo: 'o/r', app: { app_id: '${GH_APP_ID}', private_key: '${GH_KEY}', installation_id: '1' } } };
    const off = parseConfig({ ...minimalRaw(), code_host: codeHost }, testEnv);
    expect(off.warnings).toEqual([
      '${GH_APP_ID} is unset; it is used only by code_host (fix is not configured), which is off. Set it before turning that on.',
      '${GH_KEY} is unset; it is used only by code_host (fix is not configured), which is off. Set it before turning that on.',
    ]);
    const sinks = parseConfig({ ...minimalRaw(), notifications: { enabled: false, sink_options: { 'sink-x': { token: '${SINK_TOKEN}' } } } }, testEnv);
    expect(sinks.warnings.join('\n')).toMatch(/SINK_TOKEN.*notifications \(notifications.enabled is false\)/);
    // A variable used both by an unused section and by one in use is still refused.
    const raw = minimalRaw() as Record<string, any>;
    raw.target.accounts[0].password = '${GH_KEY}';
    expect(() => parseConfig({ ...raw, code_host: codeHost }, testEnv)).toThrow(/GH_KEY \(target.accounts.0.password, code_host.options.app.private_key\)/);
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

  it('examples/basset.yaml is valid with only examples/.env.example: no fixer secrets, one harness CLI', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    const { parse } = require('yaml') as typeof import('yaml');
    const root = join(import.meta.dirname, '..', '..', '..');
    const env: Record<string, string> = {};
    for (const line of readFileSync(join(root, 'examples', '.env.example'), 'utf8').split('\n')) {
      const m = /^([A-Z_]+)=(.*)$/.exec(line); if (m) env[m[1]!] = m[2]!;
    }
    const c = parseConfig(parse(readFileSync(join(root, 'examples', 'basset.yaml'), 'utf8')), env).config;
    expect(c.scout).toMatchObject({ enabled: true, notes_token_cap: 1500, notify_probe: { member: 'welcome' } });
    expect(c.notifications.flows.some((f) => f.id === 'welcome')).toBe(true);
    expect(c.fix).toBeNull();
    expect(c.code_host).toBeNull();
    expect(new Set([c.harness.default, ...Object.values(c.harness.roles).map((r) => r?.harness)])).toEqual(new Set(['claude-code']));
  });
});
