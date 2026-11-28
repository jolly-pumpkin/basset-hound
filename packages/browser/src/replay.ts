// Step replay for classify stage 1 ("confirm"): a finding's recorded steps are replayed in a
// fresh, logged-in context through the session, and so through the Guard (a replay can never do
// what an agent could not), with the hard-signal collectors on. The result carries the signals
// seen (the core checks them for the finding's fingerprint), a capture at the last step
// (screenshot, console, network, DOM) as evidence, a text summary for the confirm judge, and the
// visible text of the cited selector (for AI repro assertions).
import type { Page } from 'playwright';
import { trimmedDom } from './dom.ts';
import type { BrowserSession } from './session.ts';
import type { SignalHub } from './signals/index.ts';
import type { RawFinding, Step } from './types.ts';
import { networkQuiet } from './util.ts';

export interface ReplayResult {
  /** Every step ran. */
  completed: boolean;
  /** Why the replay stopped early (guard refusal, missing element, ...). */
  error: string | null;
  /** Hard signals seen during the replay. */
  signals: RawFinding[];
  /** Capture at the last step: screenshot, console, network, DOM. */
  evidenceIds: string[];
  /** Visible text (or form value) of the cited selector after the last step; null if absent. */
  citedText: string | null;
  /** Text for the judge: console and network lines, and the page's trimmed DOM. */
  console: string[];
  network: string[];
  dom: string;
}

/** Visible text of an element, or its value for form controls, whitespace-normalized. */
export async function elementText(page: Page, selector: string): Promise<string | null> {
  const loc = page.locator(selector).first();
  if (!(await loc.count().catch(() => 0))) return null;
  return loc.evaluate((el) => {
    const v = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
      ? el.value : (el as HTMLElement).innerText ?? el.textContent ?? '';
    return v.replace(/\s+/g, ' ').trim();
  }).catch(() => null);
}

/** Runs one recorded step through the session (and so through the Guard). */
export async function runStep(session: BrowserSession, hub: SignalHub, s: Step): Promise<void> {
  const page = session.page;
  switch (s.action) {
    case 'navigate': await session.navigate(s.target ?? new URL(s.url).pathname); return;
    case 'type': await session.type(s.target!, s.value ?? ''); return;
    case 'select': await session.select(s.target!, (s.value ?? '').split(',')); return;
    case 'press': await session.press(s.value ?? 'Enter'); return;
    case 'click': case 'submit':
      // Probe steps note how they clicked: 'dblclick', or 'twice, 50 ms apart'.
      if (s.value === 'dblclick') await session.dblclick(s.target!);
      else if (s.value?.startsWith('twice')) await session.click(s.target!, { twice: true });
      else await session.click(s.target!);
      return;
    case 'reload': await page.reload(); break;
    case 'back': await page.goBack(); break;
  }
  await networkQuiet(page, 5000);
  await hub.afterNavigation(page);
}

/** The selector an AI finding cites: the target of its last targeted step. */
export function citedSelector(steps: readonly Step[]): string | null {
  return steps.filter((s) => s.target && s.action !== 'navigate').at(-1)?.target ?? null;
}

export async function replaySteps(steps: readonly Step[], rc: { session: BrowserSession; hub: SignalHub },
  o: { citedSelector?: string | null; label?: string } = {}): Promise<ReplayResult> {
  const { session, hub } = rc;
  let error: string | null = null;
  let completed = true;
  for (const s of steps) {
    try { await runStep(session, hub, s); } catch (e) {
      error = `step ${s.n} (${s.action} ${s.target ?? s.value ?? ''}): ${(e as Error).message.split('\n')[0]}`.slice(0, 500);
      completed = false;
      break;
    }
  }
  await hub.settle();
  const citedText = o.citedSelector ? await elementText(session.page, o.citedSelector) : null;
  let evidenceIds: string[] = [];
  try { evidenceIds = (await session.capture(o.label ?? 'replay')).evidence_ids; } catch (e) { error ??= `capture: ${(e as Error).message}`; }
  const log = session.recentLog(120_000);
  const dom = await trimmedDom(session.page).catch(() => '');
  return { completed, error, signals: hub.all.slice(), evidenceIds, citedText, console: log.console, network: log.network, dom };
}
