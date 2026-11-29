// Posts through the configured Notifier plugin (notifier in basset.yaml; notifier-console by
// default). A failed post is logged and audited, never fatal: alerts must not stop the job that
// raised them.
import type { Notifier } from '@basset/plugin-api';
import { pluginsFor } from './browser.ts';
import type { CoreContext } from './jobs/types.ts';

export type NotifyLevel = 'info' | 'ask' | 'alert';

export async function notifierFor(ctx: CoreContext): Promise<Notifier> {
  const plugins = await pluginsFor(ctx);
  return await plugins.create('notifier', ctx.config.notifier.plugin, ctx.config.notifier.options) as Notifier;
}

export async function notify(ctx: CoreContext, m: { level: NotifyLevel; text: string; link?: string }, actor = 'scheduler'): Promise<boolean> {
  try {
    await (await notifierFor(ctx)).post(m);
    ctx.db.repos.audit.insert({ actor, action: 'notifier.post', subject: m.level, detail: { text: m.text.slice(0, 500), link: m.link ?? null } });
    return true;
  } catch (e) {
    ctx.log.warn({ err: (e as Error).message }, 'notifier post failed');
    ctx.db.repos.audit.insert({ actor, action: 'notifier.failed', subject: m.level, detail: { error: (e as Error).message } });
    return false;
  }
}
