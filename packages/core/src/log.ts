// pino JSON-lines logger with a redaction filter that masks every loaded secret value
// and common token patterns before anything reaches the output stream.
import pino, { type Logger } from 'pino';

const TOKEN_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,           // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,                // model provider API keys
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,        // chat tokens
  /\bAKIA[0-9A-Z]{16}\b/g,                     // cloud access key ids
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g,
];

export const REDACTED = '[REDACTED]';

// Secrets learned while running, not loaded from config: the values generated for, or captured
// from, a test account Basset creates (design addendum 49). Every redactor, including ones made
// before the value existed (the logger, Facts), masks them from the moment they are added.
const RUNTIME_SECRETS = new Set<string>();

/** Adds a value every redactor masks from now on (process-wide). Values shorter than 4 chars are ignored. */
export function addRuntimeSecret(value: string | null | undefined): void {
  if (value && value.length >= 4) RUNTIME_SECRETS.add(value);
}

/** Runtime secrets currently masked (tests). */
export function runtimeSecrets(): readonly string[] { return [...RUNTIME_SECRETS]; }

export function createRedactor(secrets: readonly string[]): (s: string) => string {
  const fixed = [...new Set(secrets)].filter((s) => s.length >= 4);
  let cachedSize = -1;
  let literal: string[] = [];
  const current = () => {
    if (cachedSize !== RUNTIME_SECRETS.size) {
      cachedSize = RUNTIME_SECRETS.size;
      literal = [...new Set([...fixed, ...RUNTIME_SECRETS])].sort((a, b) => b.length - a.length);
    }
    return literal;
  };
  return (input: string) => {
    const literal = current();
    let out = input;
    for (const s of literal) out = out.split(s).join(REDACTED);
    // JSON-escaped forms of secrets (quotes, backslashes) also get masked.
    for (const s of literal) {
      const escaped = JSON.stringify(s).slice(1, -1);
      if (escaped !== s) out = out.split(escaped).join(REDACTED);
    }
    for (const re of TOKEN_PATTERNS) out = out.replace(re, REDACTED);
    return out;
  };
}

export interface LoggerOptions {
  secrets?: readonly string[];
  level?: string;
  destination?: { write(s: string): unknown };
  base?: Record<string, unknown>;
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const redact = createRedactor(opts.secrets ?? []);
  const dest = opts.destination ?? process.stderr;
  return pino(
    { level: opts.level ?? process.env.BASSET_LOG_LEVEL ?? 'info', base: opts.base ?? null,
      timestamp: pino.stdTimeFunctions.isoTime },
    { write: (line: string) => { dest.write(redact(line)); } },
  );
}

export type { Logger } from 'pino';
