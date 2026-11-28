# Prompts

Role prompt templates (`<role>.md`) are copied verbatim from the *Agent prompt templates* document. There are 7 roles:

- `explore`, `crawl_ui`, `crawl_notify`, `classify`, `fix` and `review_pr` (the doc's "PR judge").
- `revise`: the fix prompt plus a `<review_comments>` block and the `REVIEWER_DISAGREEMENT` stop rule, as the doc describes.

The other files:

- `crawl_ui.modes.md` holds the four crawler mode blocks from the doc's "Mode blocks" table.
- `<role>.schema.ts` holds the Zod result schemas inside the common envelope (`envelope.schema.ts`). The schemas are kept flat: string enums, no `oneOf`, every field required with `null` allowed.

Templates change only through a reviewed PR that bumps the prompt version.

Rendering:

- `basset prompts render <role>` prints a rendered prompt and its hash.
- The `<inputs>` block becomes the prompt passed to the harness. The rest becomes AGENTS.md / CLAUDE.md / GEMINI.md.
- The hash is the sha256 of that rendered instruction text (for `crawl_ui`, together with the mode table).
- The doc's trailing `  # ...` slot annotations are stripped when rendering.
