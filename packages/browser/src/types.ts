// Shared shapes for the browser package. The core turns RawFindings into `findings` rows.
import type { EvidenceRef } from '@basset/plugin-api';

export type SignalKind = 'console_error' | 'network_error' | 'dead_link' | 'a11y_violation' | 'overflow';
export type ProbeKind = 'double_submit' | 'slow_network' | 'back_refresh' | 'two_tabs';

/** Where evidence goes. The core implements it with the evidence plugin and the `evidence` table. */
export interface EvidenceWriter {
  save(e: { kind: EvidenceRef['kind']; name: string; data: Buffer | string; mime: string; caption?: string }): Promise<string>;
}

/** A recorded action, replayable as a repro step. */
export interface Step {
  n: number;
  action: 'navigate' | 'click' | 'type' | 'select' | 'press' | 'reload' | 'back' | 'submit';
  target?: string;
  value?: string;
  url: string;
  at: string;
}

export interface RawFinding {
  source: 'signal' | 'probe';
  kind: SignalKind | ProbeKind;
  title: string;
  observed: string;
  expected: string | null;
  /** Route path where it happened (the core templates it). */
  path: string;
  /**
   * Input to the fingerprint's normalized signature: the console message or URL path for console,
   * network and link findings; the nearest stable selector for DOM findings.
   */
  signature: string;
  signatureType: 'message' | 'url' | 'selector';
  evidenceIds: string[];
  steps: Step[];
  severity: 'critical' | 'major' | 'minor' | 'trivial' | null;
}
