// The fixed verification table posted as the PR's first comment (technical design, "Fixer
// verification": results are written to verifications and posted in a fixed table).
import type { CheckResult } from './checks.ts';

export const TABLE_ORDER = ['no_weakened_tests', 'scope', 'fail_first', 'suite', 'ci', 'repro_gone', 'review_pr'] as const;

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

export function verificationTable(headSha: string, results: CheckResult[], extra: string | null = null): string {
  const rows = TABLE_ORDER.flatMap((name) => results.filter((r) => r.name === name)).map((r) =>
    `| ${r.name} | ${r.skipped ? 'skipped' : r.passed ? 'pass' : 'fail'} | ${cell(r.detail.slice(0, 1500))} |`);
  const verdict = results.every((r) => r.passed) ? 'All checks passed: ready for review.' : 'Not ready: at least one check failed.';
  return [`**Basset verification** for \`${headSha.slice(0, 12)}\``, '', '| Check | Result | Detail |', '| --- | --- | --- |', ...rows, '',
    verdict, ...(extra ? ['', extra] : [])].join('\n');
}
