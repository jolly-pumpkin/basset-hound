// Compiles a confirmed finding's repro script (design addendum 12): repro/<ticket>.spec.ts beside
// basset.yaml, recorded in tickets.repro_script_uri. The assertion comes from the recurring signal
// or probe finding seen in the replays, or, for AI findings, from the cited element's text when every
// replay recorded the same text (otherwise the script is replay-only).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compileRepro, type ReproAssertion } from '@basset/browser';
import type { CoreContext } from '../jobs/types.ts';
import type { FindingRow } from '../db/rows.ts';
import { normalizeText } from '../fingerprint.ts';
import { citedSelectorOf } from './util.ts';
import type { ReplayOutcome } from './stage1.ts';
import { stepsOf } from './stage1.ts';
import type { JobContext } from '../jobs/types.ts';

export function reproDir(ctx: CoreContext): string {
  return join(ctx.baseDir ?? dirname(ctx.config.db), 'repro');
}

export function assertionFor(f: FindingRow, replays: ReplayOutcome[]): ReproAssertion {
  if (f.surface !== 'ui') return { kind: 'none', reason: 'a notification finding is re-checked by running its flow again (crawl.notify), not by a browser script' };
  const match = replays.find((r) => r.match)?.match ?? null;
  if (f.source === 'signal') {
    if (!match) return { kind: 'none', reason: 'no replay reproduced the signal' };
    switch (f.kind) {
      case 'console_error': return { kind: 'console', signature: normalizeText(match.signature) };
      case 'network_error': return { kind: 'network', signature: normalizeText(match.signature) };
      case 'dead_link': return { kind: 'dead_link', path: match.signature };
      case 'a11y_violation': return { kind: 'a11y', ruleId: match.signature.split(' ')[0]! };
      case 'overflow': return { kind: 'overflow', selector: match.signature, width: 375 };
    }
    return { kind: 'none', reason: `no assertion template for signal kind ${f.kind}` };
  }
  if (f.source === 'probe') {
    if (f.kind === 'double_submit') return { kind: 'double_submit' };
    if (f.kind === 'back_refresh' && /sends the form again/.test(f.title)) return { kind: 'resubmit' };
    return { kind: 'none', reason: `the ${f.kind} probe's condition (throttling, a second tab, or a changed confirmation) is checked by the probe, not by a standalone script` };
  }
  const texts = replays.map((r) => r.citedText);
  const sel = citedSelectorOf(f);
  if (sel && texts.length && texts.every((t) => t !== null && t === texts[0])) return { kind: 'text', selector: sel, text: texts[0]! };
  return { kind: 'none', reason: sel ? 'the replays recorded different text at the cited element' : 'the finding cites no element' };
}

/** Writes repro/<ticket>.spec.ts and returns its path and assertion. */
export function writeRepro(ctx: JobContext, ticketId: string, f: FindingRow, replays: ReplayOutcome[]): { path: string; assertion: ReproAssertion } {
  const assertion = assertionFor(f, replays);
  const secrets = ctx.config.target.accounts.map((a) => a.password).filter(Boolean);
  const text = compileRepro({
    ticketId, findingId: f.id, title: f.title, findingKind: f.kind, baseUrl: ctx.config.target.base_url,
    viewport: ctx.config.crawl.viewports[0] ?? { w: 1280, h: 800 }, steps: stepsOf(ctx, f), assertion, secrets,
  });
  const dir = reproDir(ctx);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${ticketId}.spec.ts`);
  writeFileSync(path, text);
  return { path, assertion };
}
