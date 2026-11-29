// Interfaces plugins implement (technical design, "Interfaces plugins implement").
import type {
  BrowserContext, CapturedMessage, EvidenceRef, ExternalChange, Page, PrDraft, PrRecord,
  PrStatus, TestAccount, TicketView,
} from './types.ts';

export interface Tracker {                    // mirror of the local board
  id: string;
  upsertTicket(t: TicketView): Promise<{ externalId: string; url: string }>;
  pullChanges(since: Date): Promise<ExternalChange[]>;  // human state moves, verdicts, comments
  comment(externalId: string, body: string): Promise<void>;
}

export interface CodeHost {
  createBranch(repo: string, name: string, fromSha: string): Promise<void>;
  openDraftPr(p: PrDraft): Promise<{ number: number; url: string }>;
  markReady(repo: string, number: number): Promise<void>;
  comment(repo: string, number: number, body: string): Promise<void>;
  getStatus(repo: string, number: number): Promise<PrStatus>;  // CI, reviews, merged
}

/**
 * Optional git transport a CodeHost may also offer (design addendum 23). The core clones the target
 * repo and pushes basset/* branches itself, on the Basset host; the credentials returned here never
 * enter an agent container. `username`/`password` are null for a remote that needs none (a local path).
 */
export interface CodeHostGit {
  gitRemote(repo: string): Promise<{ url: string; username: string | null; password: string | null }>;
}

/** Branches Basset may create and push (technical design, "Security and sandboxing"). */
export const BASSET_BRANCH = /^basset\/[A-Za-z0-9._/-]+$/;

export interface Notifier { post(m: { level: 'info' | 'ask' | 'alert'; text: string;
  link?: string }): Promise<void> }

export interface EvidenceStore { put(runId: string, name: string, data: Buffer,
  mime: string): Promise<EvidenceRef>; get(uri: string): Promise<Buffer>;
  purgeOlderThan(d: Date): Promise<number> }

export interface TargetAuth {                 // logs a Playwright context in as a test account
  login(ctx: BrowserContext, account: TestAccount): Promise<void>;
  isLoggedIn(page: Page): Promise<boolean>;
}

export interface MessageSink {
  list(q: { to?: string; since: Date; channel: 'email' | 'sms' }): Promise<CapturedMessage[]>;
  get(id: string): Promise<CapturedMessage>;  // raw MIME or SMS body + headers
  clear?(to: string): Promise<void>;
}

export interface EventTrigger { fire(flow: string, account: TestAccount,
  params?: Record<string, unknown>): Promise<void> }

export interface RouteSource { listRoutes(): Promise<{ path: string; roles?: string[] }[]> }

export interface ReleaseHook { onMerged(pr: PrRecord): Promise<void> }   // default no-op
