// basset.yaml schema (technical design, "basset.yaml"). Unknown keys are an error everywhere.
// Defaults follow the design's example; deployment-specific values (target, accounts) are required.
import { z } from 'zod';

const obj = z.strictObject;

export const JOB_KINDS = ['map.explore', 'crawl.ui', 'crawl.notify', 'probe.timing', 'classify', 'fix',
  'verify', 'revise', 'recheck', 'sync', 'guard', 'digest', 'housekeeping', 'scout.refresh', 'accounts.create',
  'accounts.maintain'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const CLOCK_KINDS = ['map.explore', 'crawl.ui', 'crawl.notify', 'probe.timing', 'sync', 'guard',
  'digest', 'housekeeping', 'scout.refresh', 'accounts.maintain'] as const;

export const CRAWL_MODES = ['functional', 'console', 'usability', 'visual'] as const;
const LABELS = ['confirmed', 'flaky', 'unconfirmed'] as const;
const roleKeys = ['scout', 'explore', 'crawl_ui', 'crawl_notify', 'classify', 'fix', 'revise', 'review_pr'] as const;

const pluginRef = obj({ plugin: z.string(), options: z.record(z.string(), z.unknown()).default({}) });
const nullablePluginRef = obj({ plugin: z.string().nullable(), options: z.record(z.string(), z.unknown()).default({}) });

const account = obj({
  id: z.string(), role: z.string(), username: z.string(), password: z.string(),
  email: z.string().optional(), phone: z.string().optional(), locale: z.string().default('en-US'),
});

const target = obj({
  base_url: z.url(),
  allowed_hosts: z.array(z.string()).min(1),
  third_party_hosts: z.array(z.string()).default([]),
  // null = the built-in auth-recipe plugin, which replays the scout's verified login recipe.
  auth: pluginRef.nullable().default(null),
  // Saved logins (design addendum 48). reuse off = every browser job logs in from scratch, as before.
  session: obj({
    reuse: z.boolean().default(false),                      // save each account's storage state and reuse it
    dir: z.string().default('./.basset/sessions'),          // storage state files (relative to basset.yaml)
    max_age_h: z.number().positive().default(24),           // log in again after this even if still valid
    login_timeout_s: z.number().int().positive().default(15), // per-step wait during login; ~120 for MFA push
  }).prefault({}),
  accounts: z.array(account).min(1),
  // Learned account creation (design addendum 49). Off: nothing creates accounts, as before.
  account_creation: obj({
    enabled: z.boolean().default(false),
    creator_role: z.string().nullable().default(null),       // role of a configured account that creates; null = logged-out signup
    task: z.string().default('Create one test account for the given role through the app\'s own UI'),
    start: z.string().nullable().default(null),               // optional page hint
    roles: z.array(z.string()).default([]),                   // roles the recipe may create (one recipe each)
    credentials: z.enum(['app', 'basset']).default('app'),    // app: read back with capture steps; basset: typed from {{new.*}}
    populate_timeout_s: z.number().int().positive().default(600),   // longest a wait_until step may wait
    email_template: z.string().nullable().default(null),      // credentials: basset; "basset+{{rand}}@sink.test"
    username_template: z.string().nullable().default(null),   // credentials: basset; null = the email
    max_live: z.number().int().nonnegative().default(10),     // Basset-created accounts alive at once, all roles
    max_per_day: z.number().int().nonnegative().default(20),
    ttl_h: z.number().positive().default(168),                // retire after this
    pool: z.record(z.string(), z.number().int().nonnegative()).default({}),   // accounts to keep ready per role
  }).prefault({}),
  denylist: obj({
    selectors: z.array(z.string()).default(['[data-danger]']),
    routes: z.array(z.string()).default([]),
  }).prefault({}),
  expected_status: z.record(z.string(), z.array(z.number().int())).default({}),
});

const discovery = obj({
  sitemap: z.string().default('auto'),               // auto | off | <url>
  // RouteSource plugin ids, or { plugin, options } when the plugin takes options (routes-openapi, routes-nextjs).
  route_sources: z.array(z.union([z.string(), pluginRef])).default([]),
  seeds: z.array(z.string()).default(['/']),
  pinned_flows: z.array(obj({ id: z.string(), task: z.string(), start: z.string() })).default([]),
  explore: obj({ max_depth: z.number().int().positive().default(4), max_pages: z.number().int().positive().default(500) }).prefault({}),
}).prefault({});

const crawl = obj({
  // fresh_account: each run uses a newly created account (target.account_creation), retired afterwards.
  surfaces: z.array(obj({ id: z.string(), routes: z.array(z.string()), runs_per_day: z.number().int().nonnegative(),
    fresh_account: z.boolean().default(false) }))
    .default([{ id: 'app', routes: ['/**'], runs_per_day: 2, fresh_account: false }]),
  modes: z.array(z.enum(CRAWL_MODES)).default([...CRAWL_MODES]),
  steps_per_run: z.number().int().positive().default(40),
  // Fills {{perf.slow_ms}} in the crawl_ui functional mode block (design addendum 7).
  slow_ms: z.number().int().positive().default(7000),
  viewports: z.array(obj({ w: z.number().int().positive(), h: z.number().int().positive() }))
    .default([{ w: 1280, h: 800 }, { w: 375, h: 812 }]),
  replays: z.number().int().nonnegative().default(3),
  triage_min_label: z.enum(LABELS).default('confirmed'),
  ignore: obj({
    console: z.array(z.string()).default(['ResizeObserver loop']),
    network_hosts: z.array(z.string()).default([]),
  }).prefault({}),
}).prefault({});

// A flow step (design addendum 14): replayed by the core through the Guard. Values may use the
// placeholders {{account.email}}, {{account.phone}} and {{account.id}}; never secrets.
const flowStep = obj({
  action: z.enum(['navigate', 'click', 'type', 'select', 'press', 'check', 'uncheck']),
  target: z.string().optional(),
  value: z.string().optional(),
}).refine((s) => s.action === 'press' || Boolean(s.target), { message: 'target is required for this action' });

const notifications = obj({
  enabled: z.boolean().default(false),
  sink: obj({ email: z.string().nullable().default(null), sms: z.string().nullable().default(null) }).prefault({}),
  // Options for the sink plugins, by plugin id (design addendum 17), e.g. { sink-mailpit: { url } }.
  sink_options: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  // The built-in SMS webhook (POST /sms), in the daemon and in any process that runs crawl.notify.
  sms_webhook: obj({ host: z.string().default('127.0.0.1'), port: z.number().int().min(0).max(65535).default(4318) }).prefault({}),
  sink_allowlist: obj({
    email_domains: z.array(z.string()).default([]),
    phone_numbers: z.array(z.string()).default([]),
  }).prefault({}),
  trigger: obj({ plugin: z.string().nullable().default(null), options: z.record(z.string(), z.unknown()).default({}) }).prefault({}),
  // How a captured message names its template (design addendum 14).
  template_header: z.string().default('X-Template'),
  // After every expected message arrived, wait this long for duplicates before checking.
  settle_s: z.number().nonnegative().default(5),
  // How to opt an account out of marketing mail and back in (flows with opt_out_first).
  opt_out: obj({ steps: z.array(flowStep).min(1), undo_steps: z.array(flowStep).default([]) }).nullable().default(null),
  flows: z.array(obj({
    id: z.string(), via: z.enum(['ui', 'trigger']), task: z.string(),
    account: z.string().optional(),                 // target.accounts id; default: the first account
    start: z.string().optional(),                   // the page the flow starts on (also the findings' route)
    steps: z.array(flowStep).optional(),            // via: ui
    params: z.record(z.string(), z.unknown()).optional(),   // via: trigger, passed to EventTrigger.fire
    opt_out_first: z.boolean().default(false),
    expect: z.array(obj({ channel: z.enum(['email', 'sms']), template: z.string(), within_s: z.number().int().positive(),
      marketing: z.boolean().default(false) })).min(1),
  })).default([]),
}).prefault({});

const roleHarness = obj({ harness: z.string(), model: z.string().default('default') });

const harness = obj({
  default: z.string().default('claude-code'),
  roles: z.partialRecord(z.enum(roleKeys), roleHarness).default({}),
  models: z.record(z.string(), z.record(z.string(), z.string().nullable())).default({}),
  // The debug-only interactive adapter (tmux; basset attach): which CLI it starts.
  interactive: obj({
    inner: z.enum(['claude-code', 'custom']).default('claude-code'),
    command: z.array(z.string()).nullable().default(null),   // inner: custom; {mcp_config} is replaced
  }).prefault({}),
  timeout_s: z.partialRecord(z.enum(roleKeys), z.number().int().positive())
    .default({ scout: 600, explore: 120, crawl_ui: 900, crawl_notify: 300, classify: 180, fix: 2700 }),
}).prefault({});

const reviewPr = obj({
  enabled: z.boolean().default(false),               // OPEN: optional AI PR reviewer
  harness: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
}).prefault({});

const fix = obj({
  repo: obj({ url: z.string(), default_branch: z.string().default('main'), workdir_setup: z.string().nullable().default(null) }),
  // test_cmd, single_test_cmd and repo.workdir_setup win when set; with scout.repo_scout on, a null
  // falls back to the repo scout's verified repo_setup fact (codehost.ts fixConfig).
  test_cmd: z.string().nullable().default(null),
  test_globs: z.array(z.string()).default(['**/*.{test,spec}.*', '**/test_*.py', '**/*_test.go']),
  single_test_cmd: z.string().nullable().default(null),
  forbidden_paths: z.array(z.string()).default(['.github/**', 'infra/**', '**/migrations/**', '**/*.env*']),
  max_changed_lines: z.number().int().positive().default(200),
  max_open_prs: z.number().int().nonnegative().default(5),
  per_hour: z.number().int().nonnegative().default(1),
  revision_rounds: z.number().int().nonnegative().default(1),
  preview_url_template: z.string().nullable().default(null),
});

const cron = z.string().nullable();
const schedule = obj({
  tz: z.string().default('UTC'),
  'crawl.ui': cron.default('0 9,15 * * 1-5'),
  'crawl.notify': cron.default('30 9 * * 1-5'),
  'probe.timing': cron.default('0 10 * * 1-5'),
  'map.explore': cron.default('0 6 * * 1'),
  sync: cron.default('*/5 * * * *'),
  guard: cron.default('0 * * * *'),
  digest: cron.default('0 17 * * 1-5'),
  housekeeping: cron.default('0 3 * * *'),
  // Tops up account pools and retires expired created accounts; runs only with target.account_creation.enabled.
  'accounts.maintain': cron.default('20 * * * *'),
  queue_poll_s: z.number().positive().default(30),
}).prefault({});

const concurrency = z.partialRecord(z.enum(JOB_KINDS), z.number().int().nonnegative()).default({
  'crawl.ui': 2, 'crawl.notify': 1, 'probe.timing': 1, classify: 2, fix: 1,
  verify: 1, revise: 1, recheck: 1, 'map.explore': 1, 'scout.refresh': 1, 'accounts.create': 1, 'accounts.maintain': 1,
});

const limits = obj({
  daily_spend_usd: z.number().nonnegative().default(25),
  per_job_spend_usd: z.partialRecord(z.enum(roleKeys), z.number().nonnegative())
    .default({ crawl_ui: 1.5, classify: 0.3, fix: 5 }),
  precision_pause_below: z.number().min(0).max(1).default(0.5),
  evidence_retention_days: z.number().int().positive().default(30),   // OPEN question 11
}).prefault({});

// OPEN (design addendum 41): what tells Basset a merge is deployed. Off while deployed_sha_url is
// null. sync reads it (an absolute URL, or a path on target.base_url); the same path under
// fix.preview_url_template is read for the PR's preview. json_path picks the SHA from a JSON body
// (dotted), else the body itself is the SHA.
const recheck = obj({
  deployed_sha_url: z.string().nullable().default(null),
  json_path: z.string().default('sha'),
}).prefault({});

const board = obj({
  tracker: z.string().default('tracker-local'),
  tracker_options: z.record(z.string(), z.unknown()).default({}),
  state_map: z.record(z.string(), z.enum(['new', 'triage', 'ready_to_fix', 'fixing', 'verifying',
    'in_review', 'needs_human', 'merged', 'archived', 'wont_fix'])).default({}),
}).prefault({});

const productContext = obj({
  what_good_looks_like: z.string().nullable().default(null),
  known_quirks: z.string().nullable().default(null),
  needs_design_call: z.string().nullable().default(null),
}).prefault({});

const sandbox = obj({
  runtime: z.literal('docker').default('docker'),
  /**
   * Where agent roles run: docker (per-role sandboxes) or local (directly on this machine, unsandboxed;
   * for trying Basset on the demo app, never for real targets). The global --runner flag overrides it.
   */
  runner: z.enum(['docker', 'local']).default('docker'),
  image_prefix: z.string().default('basset'),
  network: z.literal('per-role').default('per-role'),
  cpus: z.number().positive().default(2),
  memory_mb: z.number().int().positive().default(4096),
  /** Package registries the setup phase (fix.repo.workdir_setup) may reach; nothing else may (design addendum 28). */
  registry_hosts: z.array(z.string().min(1)).default(['registry.npmjs.org:443']),
}).prefault({});

// The design's scout section ("Onboarding scout"), plus notify_probe (design addendum 34): which
// notification flow the scout may trigger for an account role (job.notify_probe in the scout
// prompt). A role with no entry records no notification facts.
const scout = obj({
  enabled: z.boolean().default(true),
  refresh_after_auth_failures: z.number().int().positive().default(3),   // per role, in 24 h
  refresh_cron: cron.default('0 5 * * 1'),
  notes_dir: z.string().default('./.basset/notes'),
  notes_token_cap: z.number().int().positive().default(1500),
  repo_scout: z.boolean().default(false),            // optional, M6
  notify_probe: z.record(z.string(), z.string()).default({}),
}).prefault({});

export const configSchema = obj({
  version: z.literal(1),
  name: z.string().min(1),                           // deployment name, appears in tickets and logs
  db: z.string().default('./basset.db'),
  plugins: z.array(z.string()).default(['@basset/plugins-oss']),
  target,
  discovery,
  crawl,
  notifications,
  harness,
  scout,
  review_pr: reviewPr,
  recheck,
  fix: fix.nullable().default(null),
  schedule,
  concurrency,
  limits,
  board,
  code_host: pluginRef.nullable().default(null),
  notifier: pluginRef.default({ plugin: 'notifier-console', options: {} }),
  evidence: pluginRef.default({ plugin: 'evidence-local', options: { dir: './evidence' } }),
  release_hook: nullablePluginRef.nullable().default(null),
  product_context: productContext,
  sandbox,
  plugins_network: z.record(z.string(), z.array(z.string())).default({}),
  production_hosts: z.array(z.string()).default([]),
  allow_production: z.boolean().default(false),
  review_ui: obj({ port: z.number().int().positive().default(4317) }).prefault({}),
}).superRefine((c, ctx) => {
  accountCreationIssues(c).forEach((i) => ctx.addIssue({ code: 'custom', path: ['target', 'account_creation', ...i.path], message: i.message }));
  if (c.fix && !c.scout.repo_scout) {
    for (const k of ['test_cmd', 'single_test_cmd'] as const) {
      if (!c.fix[k]) ctx.addIssue({ code: 'custom', path: ['fix', k], message: `fix.${k} is required unless scout.repo_scout is on` });
    }
  }
});

export type BassetConfig = z.output<typeof configSchema>;

/** The domain part of an email address or template ("basset+{{rand}}@sink.test" -> "sink.test"). */
export function emailDomain(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase();
}

/** True when the domain is one of sink_allowlist.email_domains (or a subdomain of one). */
export function sinkDomainAllowed(domains: readonly string[], domain: string): boolean {
  const d = domain.toLowerCase();
  return domains.some((x) => { const a = x.toLowerCase().replace(/^@/, ''); return d === a || d.endsWith(`.${a}`); });
}

type AccountCreationInput = { target: { accounts: { role: string }[]; account_creation: {
  enabled: boolean; creator_role: string | null; roles: string[]; credentials: 'app' | 'basset';
  email_template: string | null; username_template: string | null; pool: Record<string, number> } };
  notifications: { sink_allowlist: { email_domains: string[] } } };

/** target.account_creation checks (each with a fix-it line), only when the block is enabled. */
export function accountCreationIssues(c: AccountCreationInput): { path: string[]; message: string }[] {
  const a = c.target.account_creation;
  if (!a.enabled) return [];
  const out: { path: string[]; message: string }[] = [];
  const roles = new Set(c.target.accounts.map((x) => x.role));
  if (a.creator_role !== null && !roles.has(a.creator_role)) {
    out.push({ path: ['creator_role'], message: `creator_role '${a.creator_role}' is not the role of any target.accounts entry; set it to one of ${[...roles].join(', ')}, or null for a logged-out signup` });
  }
  if (!a.roles.length) out.push({ path: ['roles'], message: 'roles is empty; list the account roles Basset may create, e.g. [member]' });
  for (const r of Object.keys(a.pool)) {
    if (!a.roles.includes(r)) out.push({ path: ['pool', r], message: `pool names role '${r}', which is not in account_creation.roles; add it there or remove it from pool` });
  }
  const domains = c.notifications.sink_allowlist.email_domains;
  if (a.credentials === 'basset') {
    if (!a.email_template) {
      out.push({ path: ['email_template'], message: 'credentials: basset needs email_template, e.g. "basset+{{rand}}@<a domain in notifications.sink_allowlist.email_domains>"' });
    } else if (!a.email_template.includes('@')) {
      out.push({ path: ['email_template'], message: `email_template "${a.email_template}" is not an email address template` });
    } else if (!sinkDomainAllowed(domains, emailDomain(a.email_template))) {
      out.push({ path: ['email_template'], message: `email_template's domain ${emailDomain(a.email_template)} is not in notifications.sink_allowlist.email_domains, so created accounts could receive real mail; add the sink's domain there or change the template` });
    } else if (!a.email_template.includes('{{rand}}')) {
      out.push({ path: ['email_template'], message: 'email_template needs {{rand}} so every created account gets its own address' });
    }
  } else {
    for (const k of ['email_template', 'username_template'] as const) {
      if (a[k]) out.push({ path: [k], message: `${k} applies only to credentials: basset (with credentials: app the app chooses the account's details); remove it` });
    }
  }
  return out;
}

/** Load-time warnings (printed, not errors). */
export function configWarnings(c: BassetConfig): string[] {
  const out: string[] = [];
  const a = c.target.account_creation;
  if (a.enabled && a.creator_role && !c.target.session.reuse) {
    out.push('target.account_creation is on but target.session.reuse is off: every account creation logs the creator in again (and may send an MFA push). Set target.session.reuse: true to log in once per saved session.');
  }
  return out;
}
export type BassetConfigInput = z.input<typeof configSchema>;

/** JSON Schema for editor completion (`basset config schema`). */
export function configJsonSchema(): Record<string, unknown> {
  return {
    ...z.toJSONSchema(configSchema, { io: 'input', unrepresentable: 'any' }),
    title: 'basset.yaml',
  } as Record<string, unknown>;
}
