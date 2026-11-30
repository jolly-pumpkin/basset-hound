// Code's checks on the account scout's result (design addendum 49), in the style of validateScout:
// every typed value is a placeholder, every goto stays on an allowed host, every recipe cites
// evidence its own run produced, plus the account-creation rules for each credentials mode.
import type { ScoutAccountResult } from '@basset/prompts';
import type { ProposeFact } from '../facts.ts';
import { isPlaceholder, placeholdersIn } from '../scout/placeholders.ts';
import { onAllowedHost } from '../scout/run.ts';
import { CAPTURE_FIELDS, type RecipeStep } from './steps.ts';

export interface AccountRecipeValue {
  steps: RecipeStep[];
  created_check: string;
  credentials: 'app' | 'basset';
  label_field_found: boolean;
  label_note: string | null;
}

export interface RetireRecipeValue {
  steps: RecipeStep[];
  gone_check: string | null;
}

/** Playwright engines that are not CSS (capture and wait_until selectors must be CSS). */
const NON_CSS = /^\s*(role|text|xpath|id|data-testid|internal|nth|visible|css)=|^\s*\/\/|>>/;

const types = (steps: RecipeStep[], ph: string) => steps.some((s) => s.action === 'type' && s.value !== null && placeholdersIn(s.value).includes(ph));

function stepProblems(steps: RecipeStep[], o: { allowedHosts: string[]; baseUrl: string; selectorPlaceholders: string[] }): string | null {
  for (const [i, s] of steps.entries()) {
    const n = `step ${i + 1} (${s.action})`;
    if (s.action !== 'goto' && s.action !== 'read_sink' && !s.selector) return `${n} needs a selector`;
    if (s.selector) {
      const bad = placeholdersIn(s.selector).filter((p) => !o.selectorPlaceholders.includes(p));
      if (bad.length) return `${n}: its selector may hold only ${o.selectorPlaceholders.map((p) => `{{${p}}}`).join(' or ')}, not {{${bad[0]}}}`;
    }
    const anyAccount = [s.selector, s.value].some((x) => x && placeholdersIn(x).some((p) => p.startsWith('account.')));
    if (anyAccount) return `${n} uses an {{account.*}} placeholder; the creator is already signed in`;
    switch (s.action) {
      case 'goto':
        if (s.value && !(onAllowedHost(s.value, o.allowedHosts, o.baseUrl) || s.value.trim() === '{{sink.latest_link}}')) {
          return `${n}: "${s.value}" is not a path on an allowed host`;
        }
        break;
      case 'type':
        if (s.value === null || !isPlaceholder(s.value)) return `${n}: typed value "${s.value}" is not a placeholder`;
        break;
      case 'wait_until':
      case 'capture':
        if (NON_CSS.test(s.selector!)) return `${n}: ${s.action} selectors must be CSS, not "${s.selector}"`;
        if (s.action === 'capture' && !(CAPTURE_FIELDS as readonly string[]).includes(s.value ?? '')) {
          return `${n}: capture value must be one of ${CAPTURE_FIELDS.join(', ')}, not "${s.value}"`;
        }
        if (s.action === 'wait_until' && s.value !== null) {
          try { JSON.parse(s.value); } catch { return `${n}: wait_until value must be null or JSON like {"reload_every_s": 10}`; }
        }
        break;
      case 'click': case 'wait_for': case 'read_sink':
        if (s.value !== null && !(isPlaceholder(s.value) || onAllowedHost(s.value, o.allowedHosts, o.baseUrl))) {
          return `${n}: value "${s.value}" is neither a placeholder nor a path on an allowed host`;
        }
        break;
      default:
        return `${n}: unknown action`;
    }
  }
  return null;
}

/** Turns an account scout result into fact proposals; anything that breaks a rule is rejected. */
export function validateAccountScout(r: ScoutAccountResult, o: { role: string; credentials: 'app' | 'basset'; runEvidence: ReadonlySet<string>;
  allowedHosts: string[]; baseUrl: string }): { proposals: ProposeFact[]; rejected: { what: string; reason: string }[] } {
  const proposals: ProposeFact[] = [];
  const rejected: { what: string; reason: string }[] = [];
  const cites = (what: string, ids: string[]) => {
    if (!ids.length) { rejected.push({ what, reason: 'cites no evidence' }); return false; }
    const bad = ids.filter((id) => !o.runEvidence.has(id));
    if (bad.length) { rejected.push({ what, reason: `cites evidence this run did not produce: ${bad.join(', ')}` }); return false; }
    return true;
  };

  const c = r.create_recipe;
  if (c) {
    const what = 'account_recipe';
    const steps = c.steps as RecipeStep[];
    const captured = new Set(steps.filter((s) => s.action === 'capture').map((s) => s.value));
    const problem = stepProblems(steps, { allowedHosts: o.allowedHosts, baseUrl: o.baseUrl, selectorPlaceholders: ['new.label'] })
      ?? (steps.some((s) => s.value && placeholdersIn(s.value).some((p) => p.startsWith('target.'))) ? 'a creation recipe cannot use {{target.*}}' : null)
      ?? (placeholdersIn(c.created_check).some((p) => p !== 'new.label') ? 'created_check may hold only {{new.label}}' : null)
      ?? (o.credentials === 'basset'
        ? (!types(steps, 'new.email') && !types(steps, 'new.username') ? 'with credentials: basset the recipe must type {{new.email}} or {{new.username}}' : null)
        : (!captured.has('username') || !captured.has('password') ? 'with credentials: app the recipe must capture username and password'
          : ['new.password', 'new.email', 'new.username'].find((p) => types(steps, p)) ? 'with credentials: app the recipe must not type {{new.password}}, {{new.email}} or {{new.username}} (the app chooses them)' : null))
      ?? (!types(steps, 'new.label') && (c.label_field_found || !c.label_note) ? 'the recipe must type {{new.label}}, or set label_field_found false and say in label_note how it finds the new row' : null);
    if (problem) rejected.push({ what, reason: problem });
    else if (cites(what, c.evidence_ids)) {
      const value: AccountRecipeValue = { steps, created_check: c.created_check, credentials: o.credentials, label_field_found: types(steps, 'new.label'), label_note: c.label_note };
      proposals.push({ kind: 'account_recipe', accountRole: o.role, key: `create:${o.role}`, value,
        note: `creates a ${o.role} account (${o.credentials === 'app' ? 'the app generates the credentials; code captures them' : 'Basset types generated credentials'})${types(steps, 'new.label') ? '' : `; no label field: ${c.label_note}`}` });
    }
  }

  const t = r.retire_recipe;
  if (t) {
    const what = 'retire_recipe';
    const steps = t.steps as RecipeStep[];
    const problem = stepProblems(steps, { allowedHosts: o.allowedHosts, baseUrl: o.baseUrl, selectorPlaceholders: ['target.username', 'target.email', 'target.label'] })
      ?? (steps.some((s) => [s.value, s.selector].some((x) => x && placeholdersIn(x).some((p) => p.startsWith('new.')))) ? 'a retire recipe cannot use {{new.*}}' : null)
      ?? (steps.some((s) => s.action === 'capture') ? 'a retire recipe cannot capture' : null)
      ?? (!steps.some((s) => [s.value, s.selector].some((x) => x && placeholdersIn(x).some((p) => p.startsWith('target.'))))
        ? 'a retire recipe must find the account by {{target.username}}, {{target.email}} or {{target.label}}' : null);
    if (problem) rejected.push({ what, reason: problem });
    else if (cites(what, t.evidence_ids)) {
      const value: RetireRecipeValue = { steps, gone_check: t.gone_check };
      proposals.push({ kind: 'retire_recipe', accountRole: o.role, key: `retire:${o.role}`, value,
        note: `retires a ${o.role} account Basset created (needs a person's approval: it deactivates users)` });
    }
  }
  return { proposals, rejected };
}
