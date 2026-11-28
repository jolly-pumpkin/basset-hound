# Contributing

Thanks for helping. A few rules keep the project healthy.

## Developer Certificate of Origin

Every commit must be signed off, certifying the [DCO](https://developercertificate.org/):

```sh
git commit -s -m "your message"
```

CI rejects pull requests with commits missing a `Signed-off-by:` line.

## Ground rules

- Build what the technical design specifies. If something is missing or contradictory, open an issue instead of inventing behavior.
- Deterministic code decides; models only propose. Validate every model output against a schema before acting on it.
- Only `@basset/harness` calls models or coding agents.
- Plugins import only `@basset/plugin-api`. The ESLint import rule enforces the package dependency rule.
- Prompt templates in `prompts/` change only through a reviewed PR that bumps the prompt version.
- Never commit a company name, internal URL, credential, or data from a real crawl. CI runs gitleaks and a denylist grep.

## Development

```sh
bun install
bun run lint && bun run typecheck && bun test   # under Bun
bun run test:node                               # the same suites under Node LTS
bun run demo                                    # the demo app on http://localhost:3100
bun run test:demo                               # the demo app's own Playwright suite
```
