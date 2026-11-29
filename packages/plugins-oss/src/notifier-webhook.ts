// notifier-webhook (technical design, "OSS plugins"): POSTs each message as JSON
// {deployment, level, text, link} to one URL. The plugin's fetch reaches only the URL's host (or
// plugins_network). Header values that hold a secret must be ${ENV} references.
import { z, type Notifier, type PluginContext } from '@basset/plugin-api';

export const notifierWebhookOptions = z.strictObject({
  url: z.url(),
  /** Extra request headers, e.g. { Authorization: '${WEBHOOK_AUTH}' }. */
  headers: z.record(z.string(), z.string()).default({}),
  timeout_ms: z.number().int().positive().default(10_000),
});

export class WebhookNotifier implements Notifier {
  readonly #o: z.output<typeof notifierWebhookOptions>;
  readonly #ctx: Pick<PluginContext, 'fetch' | 'deployment'>;
  constructor(o: z.output<typeof notifierWebhookOptions>, ctx: Pick<PluginContext, 'fetch' | 'deployment'>) { this.#o = o; this.#ctx = ctx; }

  async post(m: { level: 'info' | 'ask' | 'alert'; text: string; link?: string }): Promise<void> {
    const res = await this.#ctx.fetch(this.#o.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...this.#o.headers },
      body: JSON.stringify({ deployment: this.#ctx.deployment, level: m.level, text: m.text, link: m.link ?? null }),
      signal: AbortSignal.timeout(this.#o.timeout_ms),
    });
    if (!res.ok) throw new Error(`notifier-webhook: ${this.#o.url} answered ${res.status}`);
  }
}

export const createWebhookNotifier = (o: z.output<typeof notifierWebhookOptions>, ctx: PluginContext) => new WebhookNotifier(o, ctx);
