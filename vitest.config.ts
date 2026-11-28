// Node LTS fallback: the same suites `bun test` runs, executed by Vitest on Node.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'prompts/**/*.test.ts', 'conformance/**/*.test.ts', 'scripts/**/*.test.ts'],
    pool: 'forks',
    // The demo-app suites share one running app (and its in-memory store), so files run one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
