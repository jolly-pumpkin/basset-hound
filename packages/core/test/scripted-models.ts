// Model stand-in for the M4 demo scenario (FakeHarness-style, no model): explore names pages,
// crawl_ui fills and submits forms generically through Basset's MCP server and files no AI
// findings, the confirm judge says present, and dedupe promotes.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { doneEnvelope } from '@basset/harness';
import type { HarnessAdapter, HarnessResult, JobSpec } from '@basset/plugin-api';

async function mcp(spec: JobSpec) {
  const s = spec.mcpServers[0]!;
  const c = new Client({ name: 'scripted', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(s.url!), { requestInit: { headers: s.headers } }));
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      const r = await c.callTool({ name, arguments: args });
      return { isError: Boolean(r.isError), text: (r.content as { text: string }[])[0]!.text };
    },
    close: () => c.close(),
  };
}

export function scriptedModels(): HarnessAdapter {
  const ok = (spec: JobSpec, result: unknown, outcome: 'done' | 'nothing_found' = 'done'): HarnessResult =>
    ({ envelope: { ...doneEnvelope(spec), outcome, result }, rawFinalMessage: '', transcriptPath: '', exit: 'ok', usage: { wallMs: 1 } });
  return {
    name: 'scripted',
    capabilities: async () => ({ headless: true, mcp: true, schemaFlag: 'enforced', reportsCost: false, resume: false, attach: false }),
    health: async () => ({ ok: true }),
    async run(spec) {
      if (spec.role === 'explore') {
        const t = /template="([^"]+)"/.exec(spec.input)?.[1] ?? '/';
        return ok(spec, { page_name: `Page ${t}`, tasks: [`Use ${t}`], risky_controls: [], looks_real_data: false });
      }
      if (spec.role === 'classify') {
        if (spec.resultSchema.title === 'classify.confirm') {
          return ok(spec, { replay_results: [1, 2, 3].map((n) => ({ replay: n, description: 'same', verdict: 'present', evidence_ids: [] })), overall: 'confirmed' });
        }
        return ok(spec, { summary: 'A customer sees the defect.', candidate_comparisons: [], decision: 'promote', duplicate_of: null,
          archive_reason: null, cited_verdict_ids: [], severity: 'minor', confidence: 'high', what_would_settle_it: null });
      }
      const m = await mcp(spec);
      try {
        const dom = JSON.parse((await m.call('browser_snapshot', {})).text).dom as string;
        for (const line of dom.split('\n')) {
          const id = /<(?:input|textarea)[^>]* id="([^"]+)"/.exec(line)?.[1];
          const type = /type="([^"]+)"/.exec(line)?.[1] ?? 'text';
          if (id && ['text', 'email', 'search', 'tel', 'url'].includes(type) && !/disabled=/.test(line)) {
            await m.call('browser_type', { selector: `#${id}`, text: type === 'email' ? 'member@sink.test' : 'Basset scripted' });
          }
        }
        let clicks = 0;
        for (const line of dom.split('\n')) {
          const name = /<button[^>]*>\s*(.+)$/.exec(line)?.[1]?.trim();
          if (name && /save|send|submit|update/i.test(name) && !/disabled=/.test(line) && clicks++ < 2) {
            await m.call('browser_click', { selector: `role=button[name="${name}"]` });
          }
        }
        return ok(spec, { task_status: 'completed', steps_taken: clicks, findings: [], new_routes_seen: [] }, 'nothing_found');
      } finally { await m.close(); }
    },
  };
}

