// The scout's notes (technical design, "Where notes live" and "How roles use the notes").
// - notesFor: the {{notes.environment}} slot for one role, rendered from ACTIVE facts only, capped
//   at scout.notes_token_cap, with the fact ids it used (recorded on runs.fact_ids).
// - writeNotes: .basset/notes/{tools,login,interruptions,notifications,quirks}.md with front matter.
//   People may edit the prose section; `basset notes import` reads it back (prose only).
// Nothing secret is written: every file is checked by the same redaction filter as facts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { BassetConfig } from '../config/schema.ts';
import type { Db } from '../db/index.ts';
import { assertNoSecret, Facts, parseFactValue, type FactKind, type FactRow } from '../facts.ts';

export const NOTE_FILES = ['tools', 'login', 'interruptions', 'notifications', 'quirks'] as const;
export type NoteFile = (typeof NOTE_FILES)[number];

const FILE_KINDS: Record<NoteFile, FactKind[]> = {
  tools: ['capability', 'repo_setup'],
  login: ['login_recipe', 'logged_in_check'],
  interruptions: ['interruption', 'readiness'],
  notifications: ['notification'],
  quirks: ['quirk'],
};

const CRAWLER: FactKind[] = ['login_recipe', 'logged_in_check', 'interruption', 'readiness', 'quirk'];

/** Which fact kinds each role's notes hold (design: crawlers, crawl_notify, classify, fix). */
export function noteKindsFor(role: string, config: BassetConfig): FactKind[] {
  switch (role) {
    case 'explore': case 'crawl_ui': return CRAWLER;
    case 'crawl_notify': return [...CRAWLER, 'notification'];
    case 'classify': case 'review_pr': return ['quirk'];
    case 'fix': case 'revise': return config.scout.repo_scout ? ['quirk', 'repo_setup'] : ['quirk'];
    default: return [];
  }
}

/** One line of prose per fact, for prompts and the notes files. Values are placeholders only. */
export function describeFact(f: FactRow): string {
  const v = parseFactValue<Record<string, unknown>>(f);
  const s = (x: unknown) => (x === null || x === undefined ? '' : String(x));
  switch (f.kind) {
    case 'login_recipe': {
      const steps = (v.steps as { action: string; selector: string | null; value: string | null }[] | undefined) ?? [];
      return `Sign-in (${s(v.method)}): ${steps.map((st) => [st.action, st.selector, st.value].filter(Boolean).join(' ')).join(' -> ')}. Basset signs you in before your first step.`;
    }
    case 'logged_in_check': return `Signed in when \`${s(v.selector)}\` is visible.${v.session_note ? ` Session: ${s(v.session_note)}.` : ''}`;
    case 'interruption': return `"${s(v.name)}" appears; dismiss with \`${s(v.dismiss_selector)}\`${v.persists_after_dismiss ? ' (stays dismissed)' : ' (comes back on reload)'}. Basset dismisses it automatically; it is not a bug.`;
    case 'readiness': return `${s(v.route)} is ready when ${v.ready_selector ? `\`${s(v.ready_selector)}\` appears` : ''}${v.ready_selector && v.gone_selector ? ' and ' : ''}${v.gone_selector ? `\`${s(v.gone_selector)}\` disappears` : ''}; a slower load is not a bug.`;
    case 'notification': return `${s(v.channel)} for this role goes to ${s(v.to)} and arrives in about ${s(v.delay_s)} s.`;
    case 'quirk': return `${v.route ? `${s(v.route)}: ` : ''}${s(v.note)}`;
    case 'repo_setup': return `${f.key.replace(/^repo:/, '')}: \`${s(v.cmd)}\`${v.ready_url ? ` (ready at ${s(v.ready_url)})` : ''}${v.sample_file ? ` (e.g. ${s(v.sample_file)})` : ''}`;
    case 'capability': return `${f.key}: ${typeof v === 'object' ? JSON.stringify(v) : s(v)}`;
    // Never in any role's notes or notes file (design addendum 49); shown only in `basset notes review`.
    case 'account_recipe': case 'retire_recipe': {
      const steps = (v.steps as { action: string; selector: string | null; value: string | null }[] | undefined) ?? [];
      return `${f.kind === 'account_recipe' ? 'Creates' : 'Retires'} a ${s(f.account_role)} account: ${steps.map((st) => [st.action, st.selector, st.value].filter(Boolean).join(' ')).join(' -> ')}`;
    }
  }
}

/** Rough token count (about 4 characters a token), as used for the cap. */
export const approxTokens = (text: string) => Math.ceil(text.length / 4);

export interface RoleNotes { text: string; factIds: string[] }

/**
 * The {{notes.environment}} slot for a role run as an account role: active facts of the kinds the
 * role uses, most important first (login, interruptions, readiness, notifications, quirks, repo),
 * whole facts only, within scout.notes_token_cap tokens. 'none' when there are none.
 */
export function notesFor(db: Db, config: BassetConfig, role: string, accountRole: string | null): RoleNotes {
  const kinds = noteKindsFor(role, config);
  if (!kinds.length) return { text: 'none', factIds: [] };
  const order: FactKind[] = ['login_recipe', 'logged_in_check', 'interruption', 'readiness', 'notification', 'quirk', 'repo_setup'];
  const facts = new Facts(db).active(accountRole, kinds)
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.key.localeCompare(b.key));
  const lines: string[] = [];
  const ids: string[] = [];
  let used = 0;
  for (const f of facts) {
    const line = `- ${describeFact(f)}`;
    const t = approxTokens(line + '\n');
    if (used + t > config.scout.notes_token_cap) continue;
    lines.push(line);
    ids.push(f.id);
    used += t;
  }
  return lines.length ? { text: lines.join('\n'), factIds: ids } : { text: 'none', factIds: [] };
}

export function notesDir(config: BassetConfig, baseDir: string): string {
  const d = config.scout.notes_dir;
  return isAbsolute(d) ? d : resolve(baseDir, d);
}

export const PROSE_MARKER = '<!-- Notes from people: edit freely below this line. `basset notes import` reads it back (prose only; facts change through `basset notes review`). -->';
const proseKey = (file: NoteFile) => `notes.prose:${file}`;

function frontMatter(facts: FactRow[], now: string): string {
  const reviewed = facts.filter((f) => f.reviewed_at).sort((a, b) => (b.reviewed_at! > a.reviewed_at! ? 1 : -1))[0];
  return ['---', `generated_at: ${now}`, `reviewed_by: ${reviewed?.reviewed_by ?? 'null'}`,
    `reviewed_at: ${reviewed?.reviewed_at ?? 'null'}`, '---'].join('\n');
}

/** Renders one notes file's text. */
export function renderNoteFile(db: Db, file: NoteFile, now: string): string {
  const all = new Facts(db).list().filter((f) => FILE_KINDS[file].includes(f.kind));
  const byRole = (rows: FactRow[]) => {
    const groups = new Map<string, FactRow[]>();
    for (const f of rows) groups.set(f.account_role ?? 'all roles', [...(groups.get(f.account_role ?? 'all roles') ?? []), f]);
    return [...groups].map(([role, fs]) => `### ${role}\n\n${fs.map((f) => `- ${describeFact(f)} (fact ${f.id})`).join('\n')}`).join('\n\n');
  };
  const active = all.filter((f) => f.status === 'active');
  const proposed = all.filter((f) => f.status === 'proposed');
  const prose = db.repos.settings.get<string>(proseKey(file)) ?? '';
  return [
    frontMatter(active, now), '', `# ${file[0]!.toUpperCase()}${file.slice(1)}`, '',
    '## Active (verified by code, or approved by a person)', '', active.length ? byRole(active) : '_none_', '',
    '## Proposed (not verified; waiting for `basset notes review`)', '', proposed.length ? byRole(proposed) : '_none_', '',
    PROSE_MARKER, prose,
  ].join('\n').trimEnd() + '\n';
}

/** Writes every notes file. Refuses (and writes nothing) if any would hold a secret. */
export function writeNotes(db: Db, config: BassetConfig, baseDir: string, secrets: readonly string[], now = new Date().toISOString()): string[] {
  const dir = notesDir(config, baseDir);
  const out = NOTE_FILES.map((f) => ({ path: join(dir, `${f}.md`), text: renderNoteFile(db, f, now) }));
  for (const o of out) assertNoSecret(secrets, o.text, o.path);
  mkdirSync(dir, { recursive: true });
  for (const o of out) writeFileSync(o.path, o.text);
  return out.map((o) => o.path);
}

/** Reads people's prose edits back from the notes files (everything after the marker). */
export function importNotes(db: Db, config: BassetConfig, baseDir: string, secrets: readonly string[], actor: string): NoteFile[] {
  const dir = notesDir(config, baseDir);
  const changed: NoteFile[] = [];
  for (const f of NOTE_FILES) {
    const p = join(dir, `${f}.md`);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, 'utf8');
    const i = text.indexOf(PROSE_MARKER);
    if (i < 0) continue;
    const prose = text.slice(i + PROSE_MARKER.length).trim();
    if (prose === (db.repos.settings.get<string>(proseKey(f)) ?? '')) continue;
    assertNoSecret(secrets, prose, p);
    db.repos.settings.set(proseKey(f), prose);
    db.repos.audit.insert({ actor, action: 'notes.imported', subject: f, detail: { chars: prose.length } });
    changed.push(f);
  }
  return changed;
}
