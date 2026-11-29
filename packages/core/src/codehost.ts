// The code host for fix, revise, verify and sync (code_host in basset.yaml), plus the target repo's
// name. The plugin must also offer git transport (CodeHostGit): the core clones and pushes basset/*
// branches itself, on this host (design addendum 23).
import type { CodeHost, CodeHostGit } from '@basset/plugin-api';
import { pluginsFor } from './browser.ts';
import type { BassetConfig } from './config/schema.ts';
import { UserError } from './errors.ts';
import type { CoreContext } from './jobs/types.ts';
import type { Db } from './db/index.ts';
import { Facts, parseFactValue } from './facts.ts';

export type FixerCodeHost = CodeHost & CodeHostGit;

type FixSection = NonNullable<BassetConfig['fix']>;
/** The fix section with its commands resolved: the config's own, else the repo scout's verified ones. */
export type EffectiveFix = Omit<FixSection, 'test_cmd' | 'single_test_cmd'> & { test_cmd: string; single_test_cmd: string };

const REPO_FACT = (db: Db, key: string): string | null => {
  const f = new Facts(db).activeOne('repo_setup', null, key);
  return f ? (parseFactValue<{ cmd: string }>(f).cmd ?? null) : null;
};

/**
 * The fix section. `fix.repo.workdir_setup`, `fix.test_cmd` and `fix.single_test_cmd` win when set;
 * with scout.repo_scout on, a null one comes from the active repo_setup fact (design addendum 33).
 */
export function fixConfig(config: BassetConfig, db?: Db): EffectiveFix {
  const fix = config.fix;
  if (!fix) throw new UserError('fix is not configured in basset.yaml');
  const learned = (key: string) => (config.scout.repo_scout && db ? REPO_FACT(db, key) : null);
  const test = fix.test_cmd ?? learned('repo:test');
  const single = fix.single_test_cmd ?? learned('repo:single_test');
  if (!test || !single) {
    throw new UserError(`fix.${!test ? 'test_cmd' : 'single_test_cmd'} is not set and the repo scout has no verified command for it (run basset scout --repo)`);
  }
  return { ...fix, repo: { ...fix.repo, workdir_setup: fix.repo.workdir_setup ?? learned('repo:install') }, test_cmd: test, single_test_cmd: single };
}

/** owner/name from fix.repo.url (https://host/owner/name[.git] or git@host:owner/name.git). */
export function repoName(config: BassetConfig): string {
  if (!config.fix) throw new UserError('fix is not configured in basset.yaml');
  const url = config.fix.repo.url;
  const m = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) throw new UserError(`fix.repo.url must name owner/name: ${url}`);
  return m[1]!;
}

export async function codeHostFor(ctx: CoreContext): Promise<FixerCodeHost> {
  const ref = ctx.config.code_host;
  if (!ref) throw new UserError('code_host is not configured in basset.yaml (the fixer needs one)');
  const host = await (await pluginsFor(ctx)).create('codeHost', ref.plugin, ref.options) as FixerCodeHost;
  if (typeof host.gitRemote !== 'function') throw new UserError(`code host plugin ${ref.plugin} offers no git transport (gitRemote)`);
  return host;
}
