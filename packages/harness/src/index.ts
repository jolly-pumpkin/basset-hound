// Harness layer: every model call goes through an adapter here (technical design, "Harness
// adapters and conformance"). No other package may call a model or a coding agent.
import type { HarnessAdapter } from '@basset/plugin-api';
import type { BaseAdapterOptions } from './base.ts';
import { ClaudeCodeAdapter } from './claude-code.ts';
import { CodexAdapter } from './codex.ts';
import { doneEnvelope, FakeHarness } from './fake.ts';
import { InteractiveAdapter } from './interactive.ts';
import { OpencodeAdapter } from './opencode.ts';
import { GeminiAdapter } from './gemini.ts';

export { doneEnvelope, FakeHarness, type FakeScript, type FakeStep } from './fake.ts';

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
    return { envelope: doneEnvelope(spec) };
  });
}

export * from './base.ts';
export * from './claude-code.ts';
export * from './codex.ts';
export * from './interactive.ts';
export * from './opencode.ts';
export * from './gemini.ts';
export * from './json.ts';
export * from './process.ts';
export * from './sandbox.ts';
export * from './tools.ts';

/** Builds one real adapter by name (conformance builds its own, with case schemas). */
export function createAdapter(name: string, opts: BaseAdapterOptions = {}): HarnessAdapter {
  if (name === 'claude-code') return new ClaudeCodeAdapter(opts);
  if (name === 'codex') return new CodexAdapter(opts);
  if (name === 'opencode') return new OpencodeAdapter(opts);
  if (name === 'gemini') return new GeminiAdapter(opts);
  if (name === 'interactive') return new InteractiveAdapter({ schemas: opts.schemas, transcriptDir: opts.transcriptDir, runner: opts.runner });
  throw new Error(`No harness adapter '${name}' (built: claude-code, codex, opencode, gemini, interactive)`);
}

export function defaultHarnesses(opts: BaseAdapterOptions = {}): HarnessRegistry {
  return new HarnessRegistry()
    .register(inputScriptedFake())
    .register(new ClaudeCodeAdapter(opts))
    .register(new CodexAdapter(opts))
    .register(new OpencodeAdapter(opts))
    .register(new GeminiAdapter(opts))
    .register(new InteractiveAdapter({ schemas: opts.schemas, transcriptDir: opts.transcriptDir, runner: opts.runner }));
}
