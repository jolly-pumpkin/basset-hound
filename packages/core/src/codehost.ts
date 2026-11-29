// The code host for fix, revise, verify and sync (code_host in basset.yaml), plus the target repo's
// name. The plugin must also offer git transport (CodeHostGit): the core clones and pushes basset/*
// branches itself, on this host (design addendum 23).
import type { CodeHost, CodeHostGit } from '@basset/plugin-api';
import { pluginsFor } from './browser.ts';
import type { BassetConfig } from './config/schema.ts';
import { UserError } from './errors.ts';
import type { CoreContext } from './jobs/types.ts';

export type FixerCodeHost = CodeHost & CodeHostGit;

export function fixConfig(config: BassetConfig): NonNullable<BassetConfig['fix']> {
  if (!config.fix) throw new UserError('fix is not configured in basset.yaml');
  return config.fix;
}

/** owner/name from fix.repo.url (https://host/owner/name[.git] or git@host:owner/name.git). */
export function repoName(config: BassetConfig): string {
  const url = fixConfig(config).repo.url;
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
