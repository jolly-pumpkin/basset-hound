// Row shapes for the tables the core reads and writes. Column names match 0001_init.sql.
import type { Severity, TicketState, Verdict } from '@basset/plugin-api';

export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'dead' | 'cancelled';

export interface JobRow {
  id: string; kind: string; subject: string | null; dedupe_key: string; params: string;
  state: JobState; priority: number; not_before: string; attempts: number; max_attempts: number;
  lease_owner: string | null; lease_until: string | null; created_by: string;
  created_at: string; finished_at: string | null; error: string | null;
}

export interface RunRow {
  id: string; job_id: string; role: string; harness: string | null; model: string | null;
  mode: string | null; prompt_hash: string | null; started_at: string; ended_at: string | null;
  outcome: 'done' | 'nothing_found' | 'refused' | 'failed' | 'timeout' | null;
  refusal_code: string | null; input_tokens: number | null; output_tokens: number | null;
  cost_usd: number | null; wall_ms: number | null; transcript_uri: string | null; result_json: string | null;
  fact_ids: string | null;
}

export interface TicketRow {
  id: string; title: string; state: TicketState; severity: Severity | null; surface: string;
  route_id: string | null; primary_finding_id: string; duplicate_of: string | null;
  repro_script_uri: string | null; external_tracker: string | null; external_id: string | null;
  external_url: string | null; created_at: string; updated_at: string;
  /** Migration 0005: the merged ticket whose bug recheck found still present. */
  regression_of?: string | null;
}

export interface TicketEventRow {
  id: string; ticket_id: string; from_state: TicketState | null; to_state: TicketState;
  actor: string; reason: string | null; created_at: string;
}

export interface VerdictRow {
  id: string; ticket_id: string; verdict: Verdict; reason: string; decided_by: string;
  source: 'cli' | 'ui' | 'tracker'; created_at: string;
}

export interface PrRow {
  id: string; ticket_id: string; repo: string; branch: string; number: number | null; url: string | null;
  state: 'draft' | 'verifying' | 'ready' | 'changes_requested' | 'merged' | 'closed';
  revision_rounds: number; changed_lines: number | null; base_sha: string | null; head_sha: string | null;
  created_at: string; merged_at: string | null;
  merge_sha?: string | null; rechecked_at?: string | null;
}

export interface VerificationRow {
  id: string; pr_id: string; head_sha: string; check_name: string; passed: number; detail: string | null; created_at: string;
}

export interface EvidenceRow {
  id: string; run_id: string; kind: string; uri: string; mime: string; caption: string | null;
  sha256: string; bytes: number; created_at: string;
}

export interface AuditRow {
  id: number; at: string; actor: string; action: string; subject: string | null; detail: string | null;
}

export type RouteSource = 'sitemap' | 'manifest' | 'seed' | 'pinned' | 'explore' | 'crawl' | 'traffic';
export type RouteStatus = 'pinned' | 'active' | 'discovered' | 'gone' | 'excluded';

export interface RouteRow {
  id: string; path_template: string; title: string | null; source: RouteSource; status: RouteStatus;
  roles: string; tasks: string; weight: number; last_visited_at: string | null; consecutive_404: number;
  created_at: string; reviewed_at: string | null;
}

export interface DenylistRow {
  id: string; kind: 'selector' | 'route' | 'host'; pattern: string; status: 'proposed' | 'active' | 'rejected';
  source: string; created_at: string;
}

export interface FindingRow {
  id: string; run_id: string; route_id: string | null; surface: 'ui' | 'email' | 'sms'; source: 'signal' | 'probe' | 'ai';
  kind: string; title: string; expected: string | null; observed: string; repro_steps: string; severity: string | null;
  model_confidence: number | null; confidence_label: string | null; replays_total: number; replays_present: number;
  fingerprint: string | null; ticket_id: string | null; evidence_ids: string; created_at: string;
}

export interface FingerprintRow {
  fingerprint: string; first_finding_id: string; ticket_id: string | null; seen_count: number; last_seen_at: string;
}

export interface MessageRow {
  id: string; channel: 'email' | 'sms'; sink: string; external_id: string | null; to_addr: string; from_addr: string | null;
  subject: string | null; received_at: string; raw_uri: string; run_id: string | null;
}
