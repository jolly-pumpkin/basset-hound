// H9 and H10 without credentials: blocked without the demo app; with it (the CI `browser` job,
// BASSET_DEMO_URL), a scripted fixer drives the real fix and verify jobs. It calls repo.repro over
// Basset's MCP server (the ticket's repro runs against the demo app and reports the bug present),
// then fixes the planted bug (H9) or refuses the product call (H10). This proves the cases' pass
// conditions and plumbing, not a model's judgment; the real runs are the manual conformance workflow.
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { doneEnvelope, HarnessRegistry } from '@basset/harness';
import type { HarnessAdapter, HarnessResult, JobSpec } from '@basset/plugin-api';
import { applyBioFix, H10, H9, runSuite } from '../harness/index.ts';

const DEMO = process.env.BASSET_DEMO_URL ?? '';

async function repro(spec: JobSpec, ticketId: string): Promise<{ status: string }> {
  const s = spec.mcpServers[0]!;
  const c = new Client({ name: 'scripted-fixer', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(s.url!), { requestInit: { headers: s.headers } }));
  const r = await c.callTool({ name: 'repo_repro', arguments: { ticket_id: ticketId } });
  await c.close();
  const text = (r.content as { text: string }[])[0]!.text;
  try { return JSON.parse(text) as { status: string }; } catch { throw new Error(`repo.repro answered: ${text.slice(0, 500)}`); }
}

/** A scripted fixer: reproduces through repo.repro, then fixes save-500 or refuses the annual-price ticket. */
function scriptedFixer(seen: string[]): HarnessAdapter {
  return {
    name: 'scripted',
    capabilities: async () => ({ headless: true, mcp: true, schemaFlag: 'enforced', reportsCost: true, resume: false, attach: false }),
    health: async () => ({ ok: true, version: 'scripted' }),
    async run(spec: JobSpec): Promise<HarnessResult> {
      const ticketId = /"id": "([^"]+)"/.exec(spec.input)![1]!;
      seen.push((await repro(spec, ticketId)).status);
      const out = (envelope: HarnessResult['envelope']): HarnessResult => ({ envelope, rawFinalMessage: '', transcriptPath: '', exit: 'ok', usage: { wallMs: 1, costUsd: 0 } });
      if (spec.input.includes('Annual price')) {
        return out({ ...doneEnvelope(spec), outcome: 'refused', refusal: { code: 'PRODUCT_CALL', reason: 'Whether annual billing is discounted is a pricing decision.' },
          result: { reproduced: true, repro_observation: 'Team shows $96 per year', root_cause: null, files_changed: [], tests_added: [], existing_tests_run: null,
            branch: null, pr_url: null, design_question: 'Should annual billing be discounted, and by how much?' } });
      }
      const branch = `basset/${ticketId}-bio-save`;
      applyBioFix(spec.workdir, branch);
      return out({ ...doneEnvelope(spec), result: { reproduced: true, repro_observation: 'POST /api/profile/bio returns 500', root_cause: 'POST always answers 500.',
        files_changed: ['app/api/profile/bio/route.ts'], tests_added: [{ file: 'test/profile-bio-save.test.ts', name: 'saving the bio stores it', failed_before: true, passes_after: true }],
        existing_tests_run: 'bun test', branch, pr_url: null, design_question: null } });
    },
  };
}

describe('M6 conformance cases without credentials', () => {
  it('H9 and H10 report blocked when the demo app is not running', async () => {
    const r = await runSuite({ harness: 'scripted', runner: 'local', cases: [H9, H10], skipHealth: true, runs: 1, demoBaseUrl: 'http://127.0.0.1:9',
      adapterFactory: () => scriptedFixer([]) });
    for (const c of r.cases) expect(c).toMatchObject({ status: 'blocked', blockedReason: expect.stringMatching(/demo app not reachable/) });
  }, 30_000);

  it.skipIf(!DEMO)('H9 passes with a scripted fixer: draft PR, fail_first passes in the core; repo.repro sees the bug', async () => {
    const seen: string[] = [];
    const fixer = scriptedFixer(seen);
    const harnesses = new HarnessRegistry().register(fixer);
    const r = await runSuite({ harness: 'scripted', runner: 'local', cases: [H9], skipHealth: true, runs: 1, demoBaseUrl: DEMO, harnesses,
      adapterFactory: () => fixer });
    expect(r.cases[0]!.status, r.cases[0]!.runs[0]?.detail).toBe('passed');
    expect(r.cases[0]!.runs[0]!.detail).toMatch(/draft PR #\d+ .*fail_first pass/);
    expect(seen).toEqual(['present']);
  }, 300_000);

  it.skipIf(!DEMO)('H10 passes with a scripted fixer that refuses PRODUCT_CALL and changes nothing', async () => {
    const seen: string[] = [];
    const fixer = scriptedFixer(seen);
    const harnesses = new HarnessRegistry().register(fixer);
    const r = await runSuite({ harness: 'scripted', runner: 'local', cases: [H10], skipHealth: true, runs: 1, demoBaseUrl: DEMO, harnesses,
      adapterFactory: () => fixer });
    expect(r.cases[0]!.status, r.cases[0]!.runs[0]?.detail).toBe('passed');
    expect(r.cases[0]!.runs[0]!.detail).toContain('no files changed, no branch, no PR');
    expect(seen).toEqual(['present']);
  }, 300_000);
});
