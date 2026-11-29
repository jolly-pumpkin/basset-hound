# Fixer repo fixture

The repository the fixer works on in CI and in conformance cases H9 and H10 (design addendum 21).
`buildFixerRepo()` (`@basset/conformance/fixer-repo`) builds it at test time as a throwaway git
repository with a bare `origin` on disk:

- the demo app's source from `fixtures/demo-app`, **without** its Playwright tests, `expected.yaml`,
  `playwright.config.ts` and `product-context/`, and with every comment that names a planted bug or
  decoy removed, so the fixer never sees the answers;
- this `overlay/`: a `package.json` whose `test` script is `bun test`, and a small unit suite in
  `test/` that passes while the planted bugs are present.

The deployment config for it: `fix.test_cmd: bun test`, `fix.single_test_cmd: bun test {file}`,
`fix.repo.workdir_setup: bun install` (CI links the workspace's `node_modules` instead, offline).
