# Fixer repo fixture

The repository the fixer works on in the demo. `bun fixtures/fixer-repo/build.ts <dir>` builds it as a throwaway
git repository at `<dir>/src` with a bare `origin` at `<dir>/origin.git`:

- the demo app's source from `fixtures/demo-app`, **without** its Playwright tests, `expected.yaml`,
  `playwright.config.ts` and `product-context/`, and with every comment that names a planted bug, decoy or product
  call removed, so the fixer never sees the answers;
- this `overlay/`: a `package.json` whose `test` script is `bun test`, and a small unit suite in `test/` that
  passes while the planted bugs are present.

`examples/basset.yaml` points `repo.path` at `.basset/fixer-repo/src`, with `test_command: bun test` and a
`setup_command` that links the demo app's `node_modules` into each worktree.
