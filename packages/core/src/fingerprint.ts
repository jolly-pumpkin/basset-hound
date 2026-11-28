// Fingerprints (technical design, "Fingerprints"): sha256(surface | route_template | kind |
// normalized_signature). The normalized signature is:
//   console and network findings: the message or URL path with numbers, UUIDs and hex replaced
//     by placeholders;
//   DOM and AI findings: the nearest stable selector (test ID, then role + accessible name);
//   messages: template ID + check name.
// An exact fingerprint match merges without a model (M4).
import { createHash } from 'node:crypto';

export type SignatureType = 'message' | 'url' | 'selector' | 'template';

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /\b(?:0x[0-9a-f]+|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,})\b/gi;
const NUM = /\d+(?:\.\d+)?/g;

/** Replaces UUIDs, hex strings and numbers with placeholders (console and network signatures). */
export function normalizeText(s: string): string {
  return s.replace(UUID, '<uuid>').replace(HEX, '<hex>').replace(NUM, '<n>').replace(/\s+/g, ' ').trim();
}

export function normalizeSignature(type: SignatureType, signature: string): string {
  switch (type) {
    case 'message': case 'url': return normalizeText(signature);
    case 'selector': return signature.replace(/\s+/g, ' ').trim();
    case 'template': return signature.trim();
  }
}

export function fingerprint(f: { surface: string; routeTemplate: string; kind: string; signatureType: SignatureType; signature: string }): string {
  return createHash('sha256')
    .update([f.surface, f.routeTemplate, f.kind, normalizeSignature(f.signatureType, f.signature)].join('|'))
    .digest('hex');
}

/** Message findings: template ID + check name. */
export function messageSignature(template: string, check: string): string {
  return `${template} ${check}`;
}
