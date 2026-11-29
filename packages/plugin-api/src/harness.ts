// Harness adapter contract (technical design, "Harness adapters and conformance").
import type { ResultEnvelope, Role } from './types.ts';

export type JSONSchema = Record<string, unknown>;

export interface McpServerConfig {
  name: string;
  url?: string;                    // streamable HTTP endpoint
  command?: string; args?: string[];
  env?: Record<string, string>;
  /** HTTP headers for `url` servers; Basset's server takes `Authorization: Bearer <role token>`. */
  headers?: Record<string, string>;
}

export interface JobSpec {
  jobId: string; runId: string; role: Role;
  workdir: string;                 // inside the sandbox; contains AGENTS.md and CLAUDE.md
  systemPrompt: string;            // rendered blocks 1-8, written to AGENTS.md/CLAUDE.md
  input: string;                   // job-specific <inputs> block, passed as the prompt
  resultSchema: JSONSchema;        // envelope with the role's result schema
  mcpServers: McpServerConfig[];   // always includes Basset's MCP server, role-scoped
  allowedTools: string[];          // MCP tool names + harness built-ins the role may use
  model: string | null;            // resolved alias, null = harness default
  timeoutMs: number; maxSpendUsd: number;
  env: Record<string, string>;     // role-scoped credentials only
  /** The sandbox image to use instead of the role's own (the repo scout runs in the fix image). */
  sandboxImage?: string;
}

export interface HarnessResult {
  envelope: ResultEnvelope<unknown> | null;   // null when validation failed twice
  rawFinalMessage: string; transcriptPath: string;
  usage: { inputTokens?: number; outputTokens?: number; costUsd?: number; wallMs: number };
  exit: 'ok' | 'timeout' | 'crashed' | 'invalid_output';
}

export interface HarnessCapabilities {
  headless: boolean; mcp: boolean; schemaFlag: 'enforced' | 'accepted' | 'none';
  reportsCost: boolean; resume: boolean; attach: boolean;
}

export interface HarnessAdapter {
  name: string;                    // claude-code | codex | opencode | gemini | antigravity | interactive
  capabilities(): Promise<HarnessCapabilities>;
  health(): Promise<{ ok: boolean; version?: string; detail?: string }>;
  run(spec: JobSpec, signal: AbortSignal): Promise<HarnessResult>;
  attach?(jobId: string): Promise<void>;      // interactive adapter only
}
