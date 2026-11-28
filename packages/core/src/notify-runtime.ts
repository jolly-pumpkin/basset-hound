// The SMS webhook listener for this process (design addendum 17): started by the daemon, and by
// any process that runs crawl.notify (basset tick, run --wait), once per process. If another
// Basset process already serves the port (a daemon), its health endpoint answers and this process
// uses it.
import { pluginsFor } from './browser.ts';
import type { CoreContext } from './jobs/types.ts';
import { startSmsWebhook, type RunningSmsWebhook } from './sms-webhook.ts';

let running: Promise<RunningSmsWebhook | { url: string; external: true }> | null = null;

export async function ensureSmsWebhook(ctx: CoreContext): Promise<{ url: string }> {
  running ??= (async () => {
    const w = ctx.config.notifications.sms_webhook;
    const store = await (await pluginsFor(ctx)).create('evidence', ctx.config.evidence.plugin, ctx.config.evidence.options);
    try {
      const s = await startSmsWebhook({ db: ctx.db, store, host: w.host, port: w.port, allowlist: ctx.config.notifications.sink_allowlist.phone_numbers });
      ctx.log.info({ url: s.url }, 'SMS webhook listening');
      return s;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      const url = `http://${w.host}:${w.port}/sms`;
      const ok = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false);
      if (!ok) throw new Error(`notifications.sms_webhook port ${w.port} is in use by something that is not Basset's SMS webhook`);
      return { url, external: true as const };
    }
  })().catch((e: unknown) => { running = null; throw e; });
  return running;
}

/** Stops this process's listener (tests, daemon shutdown). */
export async function stopSmsWebhook(): Promise<void> {
  const r = running ? await running.catch(() => null) : null;
  running = null;
  if (r && 'close' in r) await r.close();
}
