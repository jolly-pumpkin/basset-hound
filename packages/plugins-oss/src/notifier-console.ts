// notifier-console: the default notifier (technical design, "OSS plugins"; open question 3). Writes
// one line per message to the daemon's stdout: `[basset <level>] <text> (<link>)`.
import { z, type Notifier } from '@basset/plugin-api';

export const notifierConsoleOptions = z.strictObject({
  /** Where the line goes: stdout (default) or stderr. */
  stream: z.enum(['stdout', 'stderr']).default('stdout'),
});

export interface LineWriter { write(s: string): unknown }

export class ConsoleNotifier implements Notifier {
  readonly #out: LineWriter;
  readonly #deployment: string;
  constructor(out: LineWriter, deployment = '') { this.#out = out; this.#deployment = deployment; }

  async post(m: { level: 'info' | 'ask' | 'alert'; text: string; link?: string }): Promise<void> {
    this.#out.write(`[basset${this.#deployment ? ` ${this.#deployment}` : ''} ${m.level}] ${m.text}${m.link ? ` (${m.link})` : ''}\n`);
  }
}

export function createConsoleNotifier(o: z.output<typeof notifierConsoleOptions>, ctx: { deployment: string }): ConsoleNotifier {
  return new ConsoleNotifier(o.stream === 'stderr' ? process.stderr : process.stdout, ctx.deployment);
}
