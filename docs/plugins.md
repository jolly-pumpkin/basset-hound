# Writing a plugin

A plugin is an npm package (or a local path) whose default export is the result of `definePlugin`. It registers named implementations of the interfaces in `@basset/plugin-api`, and `basset.yaml` selects them by id. A plugin imports only `@basset/plugin-api`. The lint rule that keeps the OSS plugins honest applies to yours too.

## The shape

```ts
import { definePlugin, z, type Notifier, type PluginContext } from '@basset/plugin-api';

const options = z.strictObject({
  url: z.url(),
  token: z.string(),                    // must be a ${ENV} reference in basset.yaml
});

class ChatNotifier implements Notifier {
  constructor(private o: z.output<typeof options>, private ctx: PluginContext) {}
  async post(m: { level: 'info' | 'ask' | 'alert'; text: string; link?: string }) {
    const r = await this.ctx.fetch(this.o.url, { method: 'POST', headers: { authorization: `Bearer ${this.o.token}` },
      body: JSON.stringify({ text: `[${m.level}] ${m.text}${m.link ? ` ${m.link}` : ''}` }) });
    if (!r.ok) throw new Error(`chat answered ${r.status}`);
  }
}

export default definePlugin({
  name: '@example/basset-chat',          // the package name
  apiVersion: 1,                         // the major version of @basset/plugin-api it targets
  provides: {
    notifier: { 'notifier-chat': { options, create: (o, ctx) => new ChatNotifier(o, ctx) } },
  },
});
```

```yaml
plugins: ['@basset/plugins-oss', '@example/basset-chat']
notifier: { plugin: notifier-chat, options: { url: 'https://chat.example.test/hook', token: '${CHAT_TOKEN}' } }
```

## Kinds

| Kind | Interface | Selected by |
| --- | --- | --- |
| `tracker` | `Tracker`: mirrors the board; reports human moves through `pullChanges` | `board.tracker` |
| `codeHost` | `CodeHost` (+ optional `CodeHostGit` transport) | `code_host` |
| `notifier` | `Notifier` | `notifier` |
| `evidence` | `EvidenceStore` | `evidence` |
| `auth` | `TargetAuth`: logs a Playwright context in as a test account | `target.auth` (default: `auth-recipe`) |
| `messageSink` | `MessageSink` | `notifications.sink` |
| `eventTrigger` | `EventTrigger` | `notifications.trigger` |
| `routeSource` | `RouteSource` | `discovery.route_sources` |
| `releaseHook` | `ReleaseHook` (`onMerged`) | `release_hook` |
| `harness` | `HarnessAdapter`: a new coding-agent CLI | `harness.default` / `harness.roles` |

## What `ctx` gives you

- `logger`: scoped to your plugin.
- `fetch`: refuses every host except those named in your options (any URL-valued option) and `plugins_network.<your id>`.
- `kv`: a key-value store namespaced to your plugin (backed by `settings`).
- `deployment` (the name), and `baseDir` (the directory of `basset.yaml`, for relative paths).

Plugins get no database handle and cannot change ticket state. A tracker reports what people did, and the core applies it through the board's state machine, which refuses anything the board does not allow.

## Rules the loader enforces

- **Options:** each implementation's Zod schema validates its options at load. Secret-looking keys (`*token*`, `*password*`, `*key*`) must be `${ENV}` references.
- **Versioning:** `apiVersion` must match `@basset/plugin-api`'s major. Otherwise the loader refuses the plugin and names the version needed.
- **Timeouts:** every method call times out after 30 s. Errors are caught, logged, and retried by the calling job.
- **Trust:** plugins run in the daemon process. v1 trusts installed plugins like any npm dependency.

## Contract suites

`@basset/plugin-api/testing` exports one suite per kind that has a contract, for your CI (Vitest):

| Suite | Checks |
| --- | --- |
| `describeTrackerContract` | upsert is idempotent by ticket id; `pullChanges` returns human moves mapped through `state_map`; comments round-trip |
| `describeCodeHostContract` | branches only under `basset/*`, draft PRs, ready for review, status with checks and reviews |
| `describeMessageSinkContract` | a message to a sink address is listed within 10 s; `get` returns raw content |
| `describeNotifierContract` | `post` delivers the text (and link) for every level; a failed delivery rejects |
| `describeRouteSourceContract` | path templates (leading `/`, `:param`, no duplicates) include the ones your fixture holds |

```ts
import { describeNotifierContract } from '@basset/plugin-api/testing';
describeNotifierContract('notifier-chat', async () => ({ notifier: makeIt(), delivered: async () => received }));
```

The OSS plugins in `packages/plugins-oss` pass the same suites, and are worked examples for every kind.
