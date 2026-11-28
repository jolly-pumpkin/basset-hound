// Harness layer: every model call goes through an adapter here. M1 ships FakeHarness only;
// the claude-code and codex adapters land in M2.
import type { HarnessAdapter } from '@basset/plugin-api';
import { FakeHarness } from './fake.ts';

export { FakeHarness, type FakeScript, type FakeStep } from './fake.ts';

export class HarnessRegistry {
  readonly #adapters = new Map<string, HarnessAdapter>();

  register(adapter: HarnessAdapter): this {
    this.#adapters.set(adapter.name, adapter);
    return this;
  }

  get(name: string): HarnessAdapter {
    const a = this.#adapters.get(name);
    if (!a) throw new Error(`No harness adapter '${name}' (available: ${this.names().join(', ') || 'none'})`);
    return a;
  }

  names(): string[] { return [...this.#adapters.keys()]; }
}

/**
 * The default FakeHarness reads its scripted step from the job input: a JSON object whose
 * `fake` field is a FakeStep. Any other input returns outcome 'done'.
 */
export function inputScriptedFake(): FakeHarness {
  return new FakeHarness((spec) => {
    try {
      const parsed = JSON.parse(spec.input) as { fake?: import('./fake.ts').FakeStep };
      if (parsed.fake) return parsed.fake;
    } catch { /* not JSON */ }
    return { envelope: { outcome: 'done', refusal: null, result: null, notes_for_humans: null } };
  });
}

export function defaultHarnesses(): HarnessRegistry {
  return new HarnessRegistry().register(inputScriptedFake());
}
