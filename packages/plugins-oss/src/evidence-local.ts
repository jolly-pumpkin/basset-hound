// evidence-local: evidence files under a local directory, one subdirectory per run.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z, type EvidenceRef, type EvidenceStore, type PluginContext } from '@basset/plugin-api';

export const evidenceLocalOptions = z.strictObject({ dir: z.string().default('./evidence') });

export function kindFor(name: string, mime: string): EvidenceRef['kind'] {
  if (/\.transcript\./.test(name)) return 'trace';
  if (mime.startsWith('image/')) return /render/.test(name) ? 'render' : 'screenshot';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/zip' || /trace/.test(name)) return 'trace';
  if (/console/.test(name)) return 'console';
  if (/network|\.har/.test(name)) return 'network';
  if (mime === 'message/rfc822' || /message/.test(name)) return 'message';
  return 'dom';
}

export class LocalEvidence implements EvidenceStore {
  readonly root: string;
  constructor(dir: string, baseDir: string) {
    this.root = isAbsolute(dir) ? dir : resolve(baseDir, dir);
  }

  async put(runId: string, name: string, data: Buffer, mime: string): Promise<EvidenceRef> {
    const safeRun = basename(runId).replace(/[^A-Za-z0-9_-]/g, '_');
    const safeName = basename(name).replace(/[^A-Za-z0-9._-]/g, '_');
    const dir = join(this.root, safeRun);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, safeName);
    writeFileSync(path, data);
    const id = `ev_${createHash('sha256').update(data).digest('hex').slice(0, 8)}${randomBytes(3).toString('hex')}`;
    return { id, kind: kindFor(safeName, mime), uri: pathToFileURL(path).href };
  }

  async get(uri: string): Promise<Buffer> {
    const path = fileURLToPath(uri);
    if (!resolve(path).startsWith(this.root + sep)) throw new Error(`evidence-local: ${uri} is outside ${this.root}`);
    return readFileSync(path);
  }

  async purgeOlderThan(d: Date): Promise<number> {
    let n = 0;
    let runs: string[] = [];
    try { runs = readdirSync(this.root); } catch { return 0; }
    for (const r of runs) {
      const dir = join(this.root, r);
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).mtime < d) { rmSync(p); n++; }
      }
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
    }
    return n;
  }
}

export function createLocalEvidence(o: z.output<typeof evidenceLocalOptions>, ctx: PluginContext): LocalEvidence {
  return new LocalEvidence(o.dir, ctx.baseDir);
}
