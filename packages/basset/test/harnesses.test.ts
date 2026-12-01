// The harness templates in examples/basset.yaml, run through `smoke` against stub CLIs that check how each real
// CLI is driven (prompt on stdin, MCP config delivery, model flag) and answer in that CLI's output format.
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../src/config.ts';
import { smoke } from '../src/runner.ts';

const EXAMPLE = join(import.meta.dir, '..', '..', '..', 'examples', 'basset.yaml');
const LINE = (h: string) => `{"role":"smoke","status":"ok","summary":"${h} ran","finding_ids":[]}`;

// Each stub fails (exit 2) unless it is called the way the real CLI needs.
const STUBS: Record<string, string> = {
  claude: `
case " $* " in *" -p "*) ;; *) exit 2;; esac
mcp=$(echo "$@" | sed -n 's/.*--mcp-config \\([^ ]*\\).*/\\1/p'); grep -q '"browser"' "$mcp" || exit 2
echo "$@" | grep -q -- '--model m-claude' || exit 2
grep -q 'smoke test' || exit 2
printf '%s\\n' '{"type":"result","subtype":"success","result":"Done.\\n${LINE('claude').replace(/"/g, '\\"')}"}'`,
  codex: `
test "$1" = exec || exit 2
eval "last=\\\${$#}"; test "$last" = - || exit 2
cmd=$(echo "$@" | sed -n 's/.*mcp_servers.browser.command="\\([^"]*\\)".*/\\1/p'); test -x "$cmd" || exit 2
echo "$@" | grep -q -- '-m m-codex' || exit 2
grep -q 'smoke test' || exit 2
printf '%s\\n' '{"type":"thread.started","thread_id":"t"}' '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"Done.\\n${LINE('codex').replace(/"/g, '\\"')}"}}' '{"type":"turn.completed","usage":{}}'`,
  opencode: `
test "$1" = run || exit 2
grep -q '"browser"' "$OPENCODE_CONFIG" || exit 2
echo "$@" | grep -q -- '-m m-opencode' || exit 2
grep -q 'smoke test' || exit 2
printf '%s\\n' '{"type":"step_start"}' '{"type":"text","part":{"type":"text","text":"${LINE('opencode').replace(/"/g, '\\"')}"}}'`,
  gemini: `
grep -q '"mcpServers"' "$GEMINI_CLI_SYSTEM_SETTINGS_PATH" || exit 2
echo "$@" | grep -q -- '-m m-gemini' || exit 2
echo "$@" | grep -q -- '--output-format json' || exit 2
grep -q 'smoke test' || exit 2
printf '%s\\n' '{"response":"Done.\\n${LINE('gemini').replace(/"/g, '\\"')}","stats":{}}'`,
};

describe('harness templates from examples/basset.yaml', () => {
  const dir = mkdtempSync(join(tmpdir(), 'basset-harness-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const yaml = readFileSync(EXAMPLE, 'utf8').replace(/^(db|evidence_dir|state_dir):.*$/gm, '').replace(/^repo:[\s\S]*?(?=^# webhook)/m, '');
  const cfg = parseConfig(yaml, join(dir, 'basset.yaml'));

  for (const h of Object.keys(STUBS)) {
    test(`${h}: prompt on stdin, MCP config delivered, summary parsed`, async () => {
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;
      try {
        expect(cfg.harnesses[h]).toBeDefined();
        const r = await smoke(cfg, h, `m-${h}`);
        expect(r).toMatchObject({ status: 'ok', summary: `${h} ran` });
      } finally { process.env.PATH = path; }
    });
  }
});
