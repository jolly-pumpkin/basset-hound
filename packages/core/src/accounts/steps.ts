// The core-side step runner for account creation and retire recipes (design addendum 49). Every
// action goes through the BrowserSession, so the Guard's allowlist and denylist checks apply as for
// any agent action. Replays have no model: values are filled here and never leave the core.
//   wait_until  polls a selector (optionally reloading) up to populate_timeout_s, enforced here
//   capture     reads an element's text into the new account's secret, never returned or recorded
import { GuardRefusal, type Guard } from '@basset/browser';
import type { TestAccount } from '@basset/plugin-api';
import type { BrowserJob } from '../browser.ts';
import type { NotifySinks } from '../jobs/crawl-notify.ts';
import type { CoreContext } from '../jobs/types.ts';
import { addRuntimeSecret } from '../log.ts';
import { fillSelector, isPlaceholder, substitute, type NewAccountValues, type RetireTarget } from '../scout/placeholders.ts';

export const CAPTURE_FIELDS = ['username', 'password', 'email', 'phone', 'login_url'] as const;
export type CaptureField = (typeof CAPTURE_FIELDS)[number];

export interface RecipeStep { action: string; selector: string | null; value: string | null }

export class RecipeReplayError extends Error {}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface WaitUntilOptions {
  visible: () => Promise<boolean>;
  reload: () => Promise<void>;
  timeoutMs: number;
  reloadEveryMs?: number | null;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  signal?: AbortSignal;
}

/**
 * Polls `visible` until it is true or `timeoutMs` passes, reloading every `reloadEveryMs` when set.
 * Page-agnostic, so the cap and the reload cadence are testable on a test clock.
 */
export async function waitUntil(o: WaitUntilOptions): Promise<{ appeared: boolean; waitedMs: number; reloads: number }> {
  const sleep = o.sleep ?? realSleep;
  const poll = o.pollMs ?? 500;
  const start = o.now();
  let lastReload = start;
  let reloads = 0;
  for (;;) {
    if (await o.visible().catch(() => false)) return { appeared: true, waitedMs: o.now() - start, reloads };
    const elapsed = o.now() - start;
    if (elapsed >= o.timeoutMs || o.signal?.aborted) return { appeared: false, waitedMs: elapsed, reloads };
    await sleep(Math.min(poll, Math.max(1, o.timeoutMs - elapsed)));
    if (o.reloadEveryMs && o.now() - lastReload >= o.reloadEveryMs && o.now() - start < o.timeoutMs) {
      await o.reload().catch(() => {});
      lastReload = o.now();
      reloads++;
    }
  }
}

/** The JSON `value` of a wait_until step: {"reload_every_s": n}, or null. */
export function parseWaitValue(value: string | null): { reload_every_s: number | null } {
  if (!value) return { reload_every_s: null };
  try {
    const v = JSON.parse(value) as { reload_every_s?: unknown };
    const n = Number(v.reload_every_s);
    return { reload_every_s: Number.isFinite(n) && n > 0 ? n : null };
  } catch { return { reload_every_s: null }; }
}

export interface StepRunDeps {
  ctx: CoreContext;
  bj: BrowserJob;
  /** Creation: the generated {{new.*}} values. */
  values?: NewAccountValues | null;
  /** Retire: the account it acts on. */
  target?: RetireTarget | null;
  /** The account {{sink.*}} reads (the new account while creating). */
  sinkAccount: TestAccount;
  sinks: NotifySinks | null;
  since: Date;
  /** Called once, right before the first click that follows a typed value (the submit). */
  onBeforeSubmit?: () => void;
  /**
   * Retire replay only: clicks on denylisted controls are allowed, but only when the row (or
   * dialog) the control sits in also shows the target's label or username. Every such click is audited.
   */
  retire?: { strictGuard: Guard; actor: string; accountId: string } | null;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

/** Text of the nearest row, list item or dialog around the element (to check it is the right account). */
async function containerText(bj: BrowserJob, selector: string): Promise<string> {
  return bj.job.page.locator(selector).first().evaluate((el) => {
    const c = el.closest('tr, [role=row], li, [role=dialog], dialog, form') ?? el.parentElement ?? el;
    return (c as HTMLElement).innerText ?? c.textContent ?? '';
  }).catch(() => '');
}

/** Runs a recipe's steps. Returns the captured fields (in memory only; the caller stores them as secrets). */
export async function runRecipeSteps(steps: RecipeStep[], d: StepRunDeps): Promise<{ captured: Partial<Record<CaptureField, string>> }> {
  const { ctx, bj } = d;
  const page = bj.job.page;
  const cfg = ctx.config.target.account_creation;
  const stepTimeout = ctx.config.target.session.login_timeout_s * 1000;
  const sel = (s: string) => fillSelector(s, { label: d.values?.label ?? null, target: d.target ?? null });
  const fill = (text: string) => substitute(text, { account: d.sinkAccount, newAccount: d.values ?? null, target: d.target ?? null,
    sinks: d.sinks, since: d.since, allowedHosts: ctx.config.target.allowed_hosts });
  const captured: Partial<Record<CaptureField, string>> = {};
  const hasType = steps.some((s) => s.action === 'type');
  let typed = false;
  let submitted = false;
  for (const [i, s] of steps.entries()) {
    if (d.signal?.aborted) throw new RecipeReplayError(`stopped before step ${i + 1}: the creation's time cap was reached`);
    const where = `step ${i + 1} (${s.action}${s.selector ? ` ${s.selector}` : ''})`;
    try {
      switch (s.action) {
        case 'goto': {
          const to = s.value && isPlaceholder(s.value) ? await fill(s.value) : (s.value ?? '/');
          await bj.session.navigate(to);
          break;
        }
        case 'click': {
          if ((typed || !hasType) && !submitted) { submitted = true; d.onBeforeSubmit?.(); }
          const target = sel(s.selector!);
          if (d.retire) {
            const denied = await d.retire.strictGuard.checkElement(page, 'click', target).then(() => false, (e) => {
              if (e instanceof GuardRefusal && e.code === 'DESTRUCTIVE') return true;
              throw e;
            });
            if (denied) {
              const text = await containerText(bj, target);
              const ids = [d.target?.label, d.target?.username].filter((x): x is string => Boolean(x));
              if (!ids.some((x) => text.includes(x))) {
                throw new RecipeReplayError(`refused to click ${s.selector}: the row it is in does not show the account's label or username, so it may be someone else's`);
              }
              ctx.db.repos.audit.insert({ actor: d.retire.actor, action: 'account.retire_denied_click', subject: d.retire.accountId, detail: { selector: s.selector } });
            }
          }
          await bj.session.click(target);
          break;
        }
        case 'type': {
          const text = s.value ?? '';
          const real = await fill(text);
          await bj.session.type(sel(s.selector!), real, { record: text });
          typed = true;
          break;
        }
        case 'wait_for':
          await page.locator(sel(s.selector!)).first().waitFor({ state: 'visible', timeout: Math.max(stepTimeout, 15_000) });
          break;
        case 'read_sink': {
          const deadline = Date.now() + 60_000;
          for (;;) {
            const got = await Promise.all([['email', d.sinks?.email, d.sinkAccount.email], ['sms', d.sinks?.sms, d.sinkAccount.phone]].map(async ([ch, sink, to]) =>
              sink && to ? (await (sink as NonNullable<NotifySinks['email']>).list({ to: to as string, since: d.since, channel: ch as 'email' | 'sms' })).length : 0));
            if (got.some((n) => n > 0)) break;
            if (Date.now() > deadline) throw new RecipeReplayError('no message reached the account\'s sink address within 60 s');
            await (d.sleep ?? realSleep)(1000);
          }
          break;
        }
        case 'wait_until': {
          const w = parseWaitValue(s.value);
          const loc = () => page.locator(sel(s.selector!)).first();
          const r = await waitUntil({
            visible: () => loc().isVisible(), reload: async () => { await page.reload({ waitUntil: 'domcontentloaded' }); },
            timeoutMs: cfg.populate_timeout_s * 1000, reloadEveryMs: w.reload_every_s ? w.reload_every_s * 1000 : null,
            now: () => Date.now(), sleep: d.sleep, signal: d.signal,
          });
          if (!r.appeared) {
            throw new RecipeReplayError(`${s.selector} did not appear within populate_timeout_s (${cfg.populate_timeout_s} s${w.reload_every_s ? `, reloading every ${w.reload_every_s} s` : ''})`);
          }
          break;
        }
        case 'capture': {
          const field = s.value as CaptureField;
          if (!(CAPTURE_FIELDS as readonly string[]).includes(field)) throw new RecipeReplayError(`capture value must be one of ${CAPTURE_FIELDS.join(', ')}`);
          const loc = page.locator(sel(s.selector!)).first();
          await loc.waitFor({ state: 'visible', timeout: Math.max(stepTimeout, 15_000) });
          const isInput = await loc.evaluate((el) => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement);
          const v = (isInput ? await loc.inputValue() : await loc.innerText()).trim();
          addRuntimeSecret(v);                // masked everywhere from this moment
          if (v) captured[field] = v;
          break;
        }
        default:
          throw new RecipeReplayError(`unknown recipe action ${s.action}`);
      }
    } catch (e) {
      if (e instanceof RecipeReplayError) throw e;
      // Errors from Playwright may quote the page; keep only the first line, which the redactor masks.
      throw new RecipeReplayError(`${where} failed: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  if (!submitted) d.onBeforeSubmit?.();
  return { captured };
}
