// Every `bun run basset ...` line in docs/quickstart.md and README.md must name commands and flags
// that exist in the CLI, so the docs cannot drift from the program again.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { buildProgram } from '../src/index.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const DOCS = ['docs/quickstart.md', 'README.md'];

/** The `basset` argument lists in a markdown file (code blocks and inline code), comments stripped. */
export function bassetLines(md: string): string[][] {
  const out: string[][] = [];
  for (const m of md.matchAll(/bun run basset((?:[ \t]+[^\s`#|&;]+)*)/g)) {
    out.push(m[1]!.trim().split(/\s+/).filter(Boolean));
  }
  return out;
}

const flagsOf = (c: Command) => c.options.flatMap((o) => [o.long, o.short].filter(Boolean) as string[]);
const takesValue = (c: Command, flag: string) => c.options.find((o) => o.long === flag || o.short === flag)?.required
  || c.options.find((o) => o.long === flag || o.short === flag)?.optional;

/** Walks argv through the command tree; returns problems (unknown command or flag). */
export function check(program: Command, argv: string[]): string[] {
  const problems: string[] = [];
  const chain: Command[] = [program];
  let cmd = program;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('-')) {
      const flag = a.split('=')[0]!;
      const owner = [...chain].reverse().find((c) => flagsOf(c).includes(flag));
      if (!owner) { problems.push(`${argv.join(' ')}: unknown flag ${flag} for '${cmd.name()}'`); continue; }
      if (!a.includes('=') && takesValue(owner, flag)) i++;
      continue;
    }
    const sub = cmd.commands.find((c) => c.name() === a || c.aliases().includes(a));
    if (sub) { cmd = sub; chain.push(sub); continue; }
    if (cmd.commands.length && !cmd.registeredArguments.length && !(cmd as unknown as { _defaultCommandName?: string })._defaultCommandName) {
      problems.push(`${argv.join(' ')}: unknown command '${a}' under '${cmd.name()}'`);
    }
    // otherwise a positional argument (job kind, id, ...)
  }
  if (cmd === program) problems.push(`${argv.join(' ')}: no command`);
  return problems;
}

describe('docs name only commands and flags that exist', () => {
  for (const doc of DOCS) {
    it(doc, () => {
      const lines = bassetLines(readFileSync(join(ROOT, doc), 'utf8'));
      expect(lines.length).toBeGreaterThan(5);
      const program = buildProgram();
      expect(lines.flatMap((argv) => check(program, argv))).toEqual([]);
    });
  }

  it('the checker catches a flag the command does not take, and an unknown command', () => {
    const program = buildProgram();
    expect(check(program, ['--config', 'x.yaml', 'run', 'probe.timing', '--bogus'])).toHaveLength(1);
    expect(check(program, ['--config', 'x.yaml', 'nope']).join('\n')).toMatch(/unknown command 'nope'/);
    expect(check(program, ['--config', 'x.yaml', 'run', 'crawl.ui', '--wait', '--runner', 'local'])).toEqual([]);
  });
});
