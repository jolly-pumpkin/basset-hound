# Prompts

Role prompt templates (`<role>.md`) are copied verbatim from the *Agent prompt templates* document. There are 8 roles (the scout among them):

- `explore`, `crawl_ui`, `crawl_notify`, `classify`, `fix` and `review_pr` (the doc's "PR judge").
- `revise`: the fix prompt plus a `<review_comments>` block and the `REVIEWER_DISAGREEMENT` stop rule, as the doc describes.

Sub-templates:

- `classify.confirm.md` is the doc's "Finding judge" (§Verifier A), copied verbatim. It runs as a `classify`-role call for AI findings in classify stage 1 (design addendum 8 in `docs/architecture.md`), with its own schema (`classify.confirm.schema.ts`) and its own prompt hash. Its JSON Schema's `title` names the template, so adapters validate its output with that schema rather than the role's.

- `scout.md` is the doc's "Scout" prompt, copied verbatim, with its schema in `scout.schema.ts`. It runs once per account role, in `basset init` and `scout.refresh`. Its `<placeholders>` render as themselves; the MCP browser tool substitutes the real values.
- `scout.repo.md` (the optional repo scout) and `scout.tools.md` (the capability probe's tool listing) are scout sub-templates that the doc does not have. They are [inferred], added by a reviewed change (design addendum 33). `scout.account.md` (learned account creation, design addendum 49) is another [inferred] scout sub-template.

**Prompt version bump (M7, design addendum 33).** `{{notes.environment}}`, the scout's verified notes for the role, is added inside every role template's `<product_context>`. Where a template had none (explore, review_pr, classify.confirm), a block-8 `<product_context>` is added after `<output>`. Every prompt hash changes with this.

The other files:

- `crawl_ui.modes.md` holds the four crawler mode blocks from the doc's "Mode blocks" table.
- `<role>.schema.ts` holds the Zod result schemas inside the common envelope (`envelope.schema.ts`). The schemas are kept flat: string enums, no `oneOf`, every field required with `null` allowed.

Templates change only through a reviewed PR that bumps the prompt version.

Rendering:

- `basset prompts render <role>` prints a rendered prompt and its hash.
- The `<inputs>` block becomes the prompt passed to the harness. The rest becomes AGENTS.md / CLAUDE.md / GEMINI.md.
- Where a template's `<inputs>` repeats an element or names a slot twice (`classify`: one `<candidate>` per candidate, `{{id}}` for ticket and candidate), the core builds the block structurally from the template's tags and passes it as `input`. The instructions, and so the hash, are unchanged.
- The hash is the sha256 of that rendered instruction text (for `crawl_ui`, together with the mode table).
- The doc's trailing `  # ...` slot annotations are stripped when rendering.
