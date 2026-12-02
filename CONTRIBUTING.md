# Contributing

Thanks for helping. A few rules keep the project healthy.

## Developer Certificate of Origin

Every commit must be signed off, certifying the [DCO](https://developercertificate.org/):

```sh
git commit -s -m "your message"
```

CI rejects pull requests with commits missing a `Signed-off-by:` line.

## Ground rules

- Prefer the harness's own tools and a prompt instruction over new code. Basset is a runner, a store and three
  prompts; no new services, queues, MCP servers or plugin systems.
- Agents change state only through `basset finding`. Pushing, PRs and anything needing credentials stay in the runner.
- Prompt changes in `prompts/` go through a reviewed PR that says what real runs showed.
- Never commit a company name, internal URL, credential, or data from a real crawl. CI runs gitleaks and a denylist grep.

## Development

```sh
bun install
bun run lint && bun run typecheck && bun test   # under Bun
bun run demo                                    # the demo app on http://localhost:3100
bun run test:demo                               # the demo app's own Playwright suite
```
