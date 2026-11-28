// Proves the import-boundary rule fails on violations and passes on allowed imports.
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const eslint = new ESLint({ cwd: root });

async function errors(filePath: string, code: string): Promise<string[]> {
  const [res] = await eslint.lintText(code, { filePath });
  return res!.messages.filter((m) => m.ruleId === 'no-restricted-imports').map((m) => m.message);
}

describe('import boundaries', () => {
  it.each([
    ['packages/plugin-api/src/x.ts', "import { Queue } from '@basset/core';", /depends on nothing/],
    ['packages/plugins-oss/src/x.ts', "import { Queue } from '@basset/core';", /only on @basset\/plugin-api/],
    ['packages/plugins-oss/src/x.ts', "import { FakeHarness } from '@basset/harness';", /only on @basset\/plugin-api/],
    ['packages/core/src/x.ts', "import { main } from '@basset/cli';", /must not depend on cli/],
    ['packages/core/src/x.ts', "import { x } from '@basset/review-ui';", /must not depend on cli or review-ui/],
    ['packages/cli/src/x.ts', "import { Queue } from '../../core/src/queue.ts';", /by name/],
  ])('%s: %s is refused', async (file, code, msg) => {
    const errs = await errors(file, code);
    expect(errs.length).toBe(1);
    expect(errs[0]).toMatch(msg);
  });

  it.each([
    ['packages/plugins-oss/src/x.ts', "import { definePlugin } from '@basset/plugin-api';"],
    ['packages/core/src/x.ts', "import { FakeHarness } from '@basset/harness';"],
    ['packages/core/src/x.ts', "import { Queue } from './queue.ts';"],
    ['packages/cli/src/x.ts', "import { main } from '@basset/core';"],
  ])('%s: %s is allowed', async (file, code) => {
    expect(await errors(file, code)).toEqual([]);
  });
});
