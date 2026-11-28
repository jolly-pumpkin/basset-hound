// Repro scripts (technical design, "Repro scripts"; design addendum 12 in docs/architecture.md).
// When classify confirms a finding, the core compiles its recorded steps into a standalone
// Playwright test (repro/<ticket>.spec.ts) that asserts the bad behavior: the test PASSES while the
// bug is present. Scripts hold no secrets: they read BASSET_BASE_URL and BASSET_STORAGE_STATE (a
// storage state the core writes after a TargetAuth login), and a typed value that equals a
// password becomes process.env.BASSET_ACCOUNT_PASSWORD.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { OVERFLOW_SCRIPT } from './signals/index.ts';
import type { Step } from './types.ts';
import { STABLE_SELECTOR_FN } from './util.ts';

/** What the script asserts, by finding kind. */
export type ReproAssertion =
  | { kind: 'console'; signature: string }           // normalized console message
  | { kind: 'network'; signature: string }           // normalized "METHOD /path STATUS"
  | { kind: 'dead_link'; path: string }
  | { kind: 'a11y'; ruleId: string }
  | { kind: 'overflow'; selector: string; width: number }
  | { kind: 'double_submit' }                        // two identical non-GET requests answered 2xx after the last click
  | { kind: 'resubmit' }                             // a non-GET request after the last reload/back
  | { kind: 'text'; selector: string; text: string } // AI findings: the cited element still shows the bad state
  | { kind: 'none'; reason: string };                // replay-only: no standalone assertion

export interface ReproSpec {
  ticketId: string;
  findingId: string;
  title: string;
  findingKind: string;
  baseUrl: string;
  viewport: { w: number; h: number };
  steps: readonly Step[];
  assertion: ReproAssertion;
  /** Values that must never appear in a script (account passwords). */
  secrets?: readonly string[];
}

/** Same placeholders as core/fingerprint.ts normalizeText (a core test keeps them identical). */
export const NORMALIZE_SRC = `(s) => s
  .replace(/\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b/gi, '<uuid>')
  .replace(/\\b(?:0x[0-9a-f]+|(?=[0-9a-f]*\\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,})\\b/gi, '<hex>')
  .replace(/\\d+(?:\\.\\d+)?/g, '<n>').replace(/\\s+/g, ' ').trim()`;

const q = (s: string) => JSON.stringify(s);

function valueExpr(v: string, secrets: readonly string[]): string {
  return secrets.some((x) => x && x === v) ? 'process.env.BASSET_ACCOUNT_PASSWORD ?? ""' : q(v);
}

function stepCode(s: Step, secrets: readonly string[]): string {
  const sel = s.target ? `page.locator(${q(s.target)}).first()` : '';
  switch (s.action) {
    case 'navigate': return `await page.goto(${q(s.target ?? new URL(s.url).pathname)}); await settle(page);`;
    case 'type': return `await ${sel}.fill(${valueExpr(s.value ?? '', secrets)}); await settle(page);`;
    case 'select': return `await ${sel}.selectOption(${JSON.stringify((s.value ?? '').split(','))}); await settle(page);`;
    case 'press': return `await page.keyboard.press(${q(s.value ?? 'Enter')}); await settle(page);`;
    case 'reload': return `mark(); await page.reload(); await settle(page);`;
    case 'back': return `mark(); await page.goBack(); await settle(page);`;
    case 'click': case 'submit':
      if (s.value === 'dblclick') return `mark(); await ${sel}.dblclick(); await settle(page, 8000);`;
      if (s.value?.startsWith('twice')) return `mark(); await ${sel}.click(); await page.waitForTimeout(50); await ${sel}.click().catch(() => {}); await settle(page, 8000);`;
      return `mark(); await ${sel}.click(); await settle(page);`;
  }
}

function assertionCode(a: ReproAssertion): string {
  switch (a.kind) {
    case 'console':
      return `expect(consoleErrors.map(normalize), 'console error still logged').toContain(${q(a.signature)});`;
    case 'network':
      return `expect(failures.map(normalize), 'request still fails').toContain(${q(a.signature)});`;
    case 'dead_link':
      return [
        `const api = await playwright.request.newContext({ baseURL: BASE, maxRedirects: 0 });   // cookie-less, like the link checker`,
        `let status = (await api.head(${q(a.path)})).status();`,
        `if (status === 405 || status === 501) status = (await api.get(${q(a.path)})).status();`,
        `await api.dispose();`,
        `expect(status >= 200 && status < 400, \`link still broken (\${status})\`).toBe(false);`,
      ].join('\n  ');
    case 'a11y':
      return [
        `const { AxeBuilder } = await import('@axe-core/playwright');`,
        `const res = await new AxeBuilder({ page }).analyze();`,
        `expect(res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id), 'violation still present').toContain(${q(a.ruleId)});`,
      ].join('\n  ');
    case 'overflow':
      return [
        `await page.setViewportSize({ width: ${a.width}, height: page.viewportSize()?.height ?? 812 });`,
        `await page.waitForTimeout(200);`,
        `const hits = await page.evaluate(${q(`(${OVERFLOW_SCRIPT})(${STABLE_SELECTOR_FN})`)}) as { selector: string }[];`,
        `expect(hits.map((h) => h.selector), 'still overflows').toContain(${q(a.selector)});`,
      ].join('\n  ');
    case 'double_submit':
      return [
        `const groups = new Map<string, number>();`,
        `for (const r of sinceMark().filter((r) => r.status !== null && r.status >= 200 && r.status < 300)) groups.set(\`\${r.method} \${r.url} \${r.body}\`, (groups.get(\`\${r.method} \${r.url} \${r.body}\`) ?? 0) + 1);`,
        `expect(Math.max(0, ...groups.values()), 'submitting twice still sends two identical requests').toBeGreaterThanOrEqual(2);`,
      ].join('\n  ');
    case 'resubmit':
      return `expect(sinceMark().length, 'the form is still sent again').toBeGreaterThan(0);`;
    case 'text':
      return [
        `const el = page.locator(${q(a.selector)}).first();`,
        `const shown = await el.evaluate((e) => (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement || e instanceof HTMLSelectElement`,
        `  ? e.value : (e as HTMLElement).innerText ?? '').replace(/\\s+/g, ' ').trim());`,
        `expect(shown, 'still shows the state the confirmed replays recorded').toBe(${q(a.text)});`,
      ].join('\n  ');
    case 'none':
      return `// Replay-only: ${a.reason.replace(/\n/g, ' ')}\n  test.info().annotations.push({ type: 'replay-only', description: ${q(a.reason)} });`;
  }
}

/** The standalone Playwright test for one confirmed finding. */
export function compileRepro(spec: ReproSpec): string {
  const secrets = spec.secrets ?? [];
  const steps = spec.steps.map((s) => `    ${stepCode(s, secrets)}`).join('\n');
  const text = `// Basset repro for ticket ${spec.ticketId} (finding ${spec.findingId}, ${spec.findingKind}).
// Generated by Basset: do not edit. It asserts the bad behavior, so it PASSES while the bug is present.
// Run: BASSET_BASE_URL=<url> BASSET_STORAGE_STATE=<logged-in storage state> npx playwright test <this file>
import { expect, test } from '@playwright/test';

const BASE = process.env.BASSET_BASE_URL ?? ${q(spec.baseUrl)};
const normalize = ${NORMALIZE_SRC};

test.use({
  baseURL: BASE,
  storageState: process.env.BASSET_STORAGE_STATE || undefined,
  viewport: { width: ${spec.viewport.w}, height: ${spec.viewport.h} },
  launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined },
});

// Waits until no request has been in flight for 500 ms (Playwright's 'networkidle' load state is
// sticky after the first load, so it cannot tell when an action's requests finish).
const inflight = new Set<unknown>();
let lastNet = Date.now();
async function settle(page: import('@playwright/test').Page, ms = 5000) {
  await page.waitForLoadState('load', { timeout: ms }).catch(() => {});
  const deadline = Date.now() + ms;
  await page.waitForTimeout(50);
  while (Date.now() < deadline && (inflight.size > 0 || Date.now() - lastNet < 500)) await page.waitForTimeout(50);
}

test(${q(spec.title)}, async ({ page, playwright }) => {
  void playwright;
  const consoleErrors: string[] = [];
  const failures: string[] = [];
  const nonGet: { method: string; url: string; body: string | null; status: number | null; n: number }[] = [];
  let marked = 0;
  const mark = () => { marked = nonGet.length; };
  const sinceMark = () => nonGet.slice(marked);
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(\`\${e.name}: \${e.message}\`));
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (r.status() >= 400) failures.push(\`\${r.request().method()} \${u.pathname} \${r.status()}\`);
    const e = nonGet.find((x) => x.status === null && x.url === r.url() && x.method === r.request().method());
    if (e) e.status = r.status();
  });
  page.on('requestfailed', (r) => failures.push(\`\${r.method()} \${new URL(r.url()).pathname} failed\`));
  page.on('request', (r) => { inflight.add(r); lastNet = Date.now(); });
  page.on('requestfinished', (r) => { inflight.delete(r); lastNet = Date.now(); });
  page.on('requestfailed', (r) => { inflight.delete(r); lastNet = Date.now(); });
  page.on('request', (r) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(r.method())) nonGet.push({ method: r.method(), url: r.url(), body: r.postData(), status: null, n: nonGet.length });
  });
  void mark; void sinceMark; void failures; void consoleErrors;

  try {
${steps}
  } catch (e) {
    // The steps no longer run (page changed, element gone): neither "present" nor "gone".
    throw new Error(\`${REPLAY_FAILED}: \${(e as Error).message}\`);
  }

  ${assertionCode(spec.assertion)}
});
`;
  for (const x of secrets) if (x && text.includes(x)) throw new Error('repro script would contain a secret');
  return text;
}

/** Marker a script throws when its steps fail before the assertion. */
export const REPLAY_FAILED = 'BASSET_REPLAY_FAILED';

/** Packages a script imports, linked next to the scripts so they resolve outside this repo. */
const RUNTIME_PACKAGES = ['@playwright/test', 'playwright', 'playwright-core', '@axe-core/playwright', 'axe-core'];

function linkRuntime(dir: string): void {
  const req = createRequire(import.meta.url);
  for (const name of RUNTIME_PACKAGES) {
    const target = join(dir, 'node_modules', name);
    if (existsSync(target)) continue;
    let pkgDir: string;
    try { pkgDir = dirname(req.resolve(`${name}/package.json`)); } catch { continue; }
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(pkgDir, target, 'dir');
  }
}

export interface ReproRun { status: 'present' | 'gone' | 'error'; exitCode: number | null; output: string }

/**
 * Runs one repro script with the Playwright test runner. A passing test means the bug is still
 * present; a failing assertion means it is gone; anything else (no browser, bad script) is an error.
 */
export async function runRepro(file: string, env: { baseUrl: string; storageState?: string | null; timeoutMs?: number;
  extraEnv?: Record<string, string> }): Promise<ReproRun> {
  const dir = dirname(file);
  linkRuntime(dir);
  const req = createRequire(import.meta.url);
  const cli = join(dirname(req.resolve('@playwright/test/package.json')), 'cli.js');
  const reportFile = join(dir, `.report-${process.pid}-${Date.now()}.json`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath.endsWith('bun') ? 'node' : process.execPath, [cli, 'test', file, '--reporter=json', '--workers=1', '--retries=0'], {
      cwd: dir,
      env: { ...process.env, ...env.extraEnv, BASSET_BASE_URL: env.baseUrl, BASSET_STORAGE_STATE: env.storageState ?? '',
        PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile, CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { out += String(d); });
    const timer = setTimeout(() => child.kill('SIGKILL'), env.timeoutMs ?? 120_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      let status: ReproRun['status'] = code === 0 ? 'present' : 'error';
      if (code !== 0 && existsSync(reportFile)) {
        try {
          const text = readFileSync(reportFile, 'utf8');
          const rep = JSON.parse(text) as { stats?: { unexpected?: number }; errors?: unknown[] };
          // A failed assertion means the bug is gone; failed steps or runner errors do not.
          if ((rep.stats?.unexpected ?? 0) > 0 && !rep.errors?.length && !text.includes(REPLAY_FAILED)) status = 'gone';
        } catch { /* keep 'error' */ }
        rmSync(reportFile, { force: true });
      }
      resolve({ status, exitCode: code, output: out.slice(-4000) });
    });
  });
}
