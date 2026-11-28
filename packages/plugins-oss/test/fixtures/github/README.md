# GitHub REST fixture

Response bodies for the GitHub REST endpoints `tracker-github` calls, in the shapes GitHub's REST
API documents (API version 2022-11-28), trimmed to the fields Basset reads plus a few neighbours.
Live recording needs a token, so these are hand-built from the documented shapes (design addendum
19 in `docs/architecture.md`). `github-fake.ts` serves them statefully: it fills in numbers, labels,
timestamps and actors as the plugin creates and updates issues, and as a test simulates people.

No real repository, account or URL appears here: the owner is `example-org`.
