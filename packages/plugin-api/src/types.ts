// Shared types. Field names are normative (technical design, "Modules and core interfaces").

export type Role = 'scout' | 'explore' | 'crawl_ui' | 'crawl_notify' | 'classify' | 'fix' | 'revise'
  | 'review_pr';                    // review_pr is optional, off by default

export type Outcome = 'done' | 'nothing_found' | 'refused' | 'failed' | 'timeout';

export interface ResultEnvelope<R> {           // every role returns this
  // schema_version, role and job_id come from the prompt templates doc's common envelope
  // (design addendum 1 in docs/architecture.md); role uses the Role names above.
  schema_version: '1';
  role: Role;
  job_id: string;
  outcome: Exclude<Outcome, 'timeout'>;
  refusal: { code: string; reason: string } | null;
  result: R | null;
  notes_for_humans: string | null;
}

export type TicketState = 'new' | 'triage' | 'ready_to_fix' | 'fixing' | 'verifying'
  | 'in_review' | 'needs_human' | 'merged' | 'archived' | 'wont_fix';

export type ConfidenceLabel = 'confirmed' | 'flaky' | 'unconfirmed';
export type Severity = 'critical' | 'major' | 'minor' | 'trivial';
export type Verdict = 'accepted' | 'rejected' | 'duplicate' | 'wont_fix';

export interface EvidenceRef { id: string; kind: 'screenshot' | 'video' | 'trace'
  | 'console' | 'network' | 'dom' | 'message' | 'render'; uri: string; caption?: string }

export const ROLES: readonly Role[] = ['scout', 'explore', 'crawl_ui', 'crawl_notify', 'classify', 'fix', 'revise', 'review_pr'];
export const OUTCOMES: readonly Outcome[] = ['done', 'nothing_found', 'refused', 'failed', 'timeout'];
export const TICKET_STATES: readonly TicketState[] = ['new', 'triage', 'ready_to_fix', 'fixing', 'verifying',
  'in_review', 'needs_human', 'merged', 'archived', 'wont_fix'];
export const VERDICTS: readonly Verdict[] = ['accepted', 'rejected', 'duplicate', 'wont_fix'];

// Supporting types referenced by the interfaces. The design doc names them without
// spelling out their fields; these are the minimal shapes the core needs and may grow
// (additively) as the milestones that use them land.

export interface TestAccount {
  id: string; role: string; username: string; password: string;
  email?: string; phone?: string; locale?: string;
}

export interface TicketView {
  id: string; title: string; state: TicketState; severity: Severity | null;
  surface: 'ui' | 'email' | 'sms'; route: string | null; url: string | null; body: string;
}

export type ExternalChange =
  | { kind: 'state'; ticketId: string; externalState: string; actor: string; at: string }
  | { kind: 'verdict'; ticketId: string; verdict: Verdict; reason: string; actor: string; at: string }
  | { kind: 'comment'; ticketId: string; body: string; actor: string; at: string };

export interface PrDraft { repo: string; branch: string; base: string; title: string; body: string }

export interface PrStatus {
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  checks: 'pending' | 'passed' | 'failed';
  reviews: { state: 'approved' | 'changes_requested' | 'commented'; author: string; body: string }[];
  mergedAt: string | null;
  /** The merge commit once merged (recheck waits for it to be deployed). Optional for older plugins. */
  mergeSha?: string | null;
}

export interface PrRecord { id: string; ticketId: string; repo: string; number: number | null;
  url: string | null; headSha: string | null; mergedAt: string | null }

export interface CapturedMessage {
  id: string; channel: 'email' | 'sms'; to: string; from: string | null;
  subject: string | null; receivedAt: string; raw: string;
}

// Browser types are structural placeholders so plugin-api keeps zero dependencies;
// TargetAuth implementations receive Playwright's BrowserContext and Page.
export interface BrowserContext { newPage(): Promise<Page> }
export interface Page { url(): string }
