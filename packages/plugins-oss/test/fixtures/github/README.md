# GitHub REST fixture

Response bodies for the GitHub REST endpoints `tracker-github` and `codehost-github` call, in the shapes GitHub's REST
API documents (API version 2022-11-28), trimmed to the fields Basset reads plus a few neighbours.
Live recording needs a token, so these are hand-built from the documented shapes (design addendum
19 in `docs/architecture.md`). `github-fake.ts` serves them statefully: it fills in numbers, labels,
timestamps and actors as the plugin creates and updates issues, and as a test simulates people.

No real repository, account or URL appears here: the owner is `example-org`.

`codehost-github` adds pulls, reviews, check runs, the repository-rules endpoint, the GraphQL
`markPullRequestReadyForReview` mutation and the App installation-token endpoint
(`pull.json`, `review.json`, `check-run.json`, `installation-token.json`). Like a repository
ruleset, the fake lets only `basset/*` refs be created.
