// The `interactive` adapter (technical design, "Per-harness invocation"): debug and last-resort
// fallback only. It starts a harness CLI interactively in a detached tmux session, gives it the
// task, and waits for a sentinel file the agent writes with its JSON. `basset attach <job>` opens
// the session. Prompt only: no schema flag; the output is validated (one repair, in the same
// session) like every adapter. It runs on the Basset host only: never in a role sandbox, so it is
// refused with the docker runner and must not be used for real jobs.
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { HarnessAdapter, HarnessCapabilities, HarnessResult, JobSpec, ResultEnvelope } from '@basset/plugin-api';
import { defaultSchemas, INSTRUCTION_FILES, repairMessage, validate, type SchemaResolver } from './base.ts';
import { extractLastJsonObject } from './json.ts';
import type { ProcessRunner } from './process.ts';
import { isMcpTool, wireToolName } from './tools.ts';

const run = promisify(execFile);

export interface InteractiveOptions {
  /** The harness CLI to start: claude-code (default) or a custom command (`command`). */
  inner?: 'claude-code' | 'custom';
  /** Custom command and arguments (inner: custom). {mcp_config} is replaced by the MCP config path. */
  command?: string[];
  /** Path or name of the inner binary (claude-code). */
  bin?: string;
  tmux?: string;
  schemas?: SchemaResolver;
  transcriptDir?: string;
  /** The runner the rest of the deployment uses: a docker runner refuses interactive runs. */
  runner?: ProcessRunner;
  pollMs?: number;
  /** Wait before typing, so the CLI's interface is up (default 3 s). */
  startDelayMs?: number;
}

/** The tmux session for a job (shared by run() and attach(), possibly in different processes). */
export const sessionName = (jobId: string) => `basset-${jobId.replace(/[^A-Za-z0-9_-]/g, '')}`;

export class InteractiveAdapter implements HarnessAdapter {
  readonly name = 'interactive';
  readonly #o: InteractiveOptions;

  constructor(o: InteractiveOptions = {}) { this.#o = o; }

  get #tmux() { return this.#o.tmux ?? 'tmux'; }

  async capabilities(): Promise<HarnessCapabilities> {
    return { headless: false, mcp: this.#o.inner !== 'custom', schemaFlag: 'none', reportsCost: false, resume: true, attach: true };
  }

  async health(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    try {
      const t = (await run(this.#tmux, ['-V'], { timeout: 10_000 })).stdout.trim();
      const bin = this.#o.inner === 'custom' ? this.#o.command?.[0] : this.#o.bin ?? 'claude';
      if (!bin) return { ok: false, version: t, detail: 'harness.interactive.command is not set' };
      const v = (await run(bin, ['--version'], { timeout: 20_000 }).catch(() => ({ stdout: '' }))).stdout.trim();
      return { ok: true, version: `${t}${v ? `; ${v}` : ''}`, detail: 'debug only: basset attach <job> opens the session' };
    } catch (e) {
      return { ok: false, detail: `tmux unavailable: ${(e as Error).message.split('\n')[0]}` };
    }
  }

  #command(spec: JobSpec, mcpConfig: string): string[] {
    if (this.#o.inner === 'custom') {
      if (!this.#o.command?.length) throw new Error('interactive: harness.interactive.command is not set');
      return this.#o.command.map((a) => a.replace('{mcp_config}', mcpConfig));
    }
    const server = spec.mcpServers[0]?.name ?? 'basset';
    const tools = spec.allowedTools.map((t) => (isMcpTool(t) ? `mcp__${server}__${wireToolName(t)}` : t)).join(',');
    return [this.#o.bin ?? 'claude', '--strict-mcp-config', '--mcp-config', mcpConfig, ...(tools ? ['--allowedTools', tools] : []),
      ...(spec.model ? ['--model', spec.model] : [])];
  }

  async run(spec: JobSpec, signal: AbortSignal): Promise<HarnessResult> {
    if (this.#o.runner?.kind === 'docker') {
      throw new Error('the interactive adapter is debug only and runs on the Basset host; use --runner local (it never runs in a role sandbox)');
    }
    const started = Date.now();
    const schema = (this.#o.schemas ?? defaultSchemas)(spec.role, spec.resultSchema);
    if (!schema) throw new Error(`interactive: no result schema for role '${spec.role}'`);
    mkdirSync(spec.workdir, { recursive: true });
    for (const f of INSTRUCTION_FILES) writeFileSync(join(spec.workdir, f), spec.systemPrompt);
    const dir = join(spec.workdir, '.basset');
    mkdirSync(dir, { recursive: true });
    const mcpServers: Record<string, unknown> = {};
    for (const s of spec.mcpServers) {
      mcpServers[s.name] = s.url ? { type: 'http', url: s.url, headers: s.headers ?? {} } : { type: 'stdio', command: s.command, args: s.args ?? [], env: s.env ?? {} };
    }
    const mcpConfig = join(dir, 'mcp.json');
    writeFileSync(mcpConfig, JSON.stringify({ mcpServers }, null, 2));
    const sentinel = join(dir, 'result.json');
    const promptFile = join(dir, 'prompt.md');
    writeFileSync(promptFile, spec.input);
    rmSync(sentinel, { force: true });

    const session = sessionName(spec.jobId);
    const transcriptDir = this.#o.transcriptDir ?? join(tmpdir(), 'basset-transcripts');
    mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = join(transcriptDir, `${spec.runId}.interactive.log`);
    const envArgs = Object.entries(spec.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    await run(this.#tmux, ['kill-session', '-t', session]).catch(() => {});
    await run(this.#tmux, ['new-session', '-d', '-s', session, '-x', '220', '-y', '50', '-c', spec.workdir, ...envArgs, '--', ...this.#command(spec, mcpConfig)]);
    const send = async (line: string) => {
      await run(this.#tmux, ['send-keys', '-t', session, '-l', line]);
      await run(this.#tmux, ['send-keys', '-t', session, 'Enter']);
    };
    const finish = async (r: Omit<HarnessResult, 'usage' | 'transcriptPath'>): Promise<HarnessResult> => {
      const pane = await run(this.#tmux, ['capture-pane', '-p', '-S', '-', '-t', session]).then((x) => x.stdout, () => '');
      writeFileSync(transcriptPath, pane);
      await run(this.#tmux, ['kill-session', '-t', session]).catch(() => {});
      return { ...r, transcriptPath, usage: { wallMs: Date.now() - started } };
    };
    const task = (extra = '') => `Read the task in ${promptFile} and do it.${extra} When you are done, write your final answer, one JSON object and nothing else, to the file ${sentinel}.`;

    await new Promise((r) => setTimeout(r, this.#o.startDelayMs ?? 3000));
    await send(task());
    const deadline = started + spec.timeoutMs;
    for (let attempt = 1; ; attempt++) {
      const text = await this.#waitFor(sentinel, deadline, signal);
      if (text === null) return finish({ envelope: null, rawFinalMessage: '', exit: 'timeout' });
      let candidate: unknown;
      try { candidate = JSON.parse(text); } catch { candidate = extractLastJsonObject(text); }
      const error = validate(schema, candidate, spec);
      if (!error) return finish({ envelope: candidate as ResultEnvelope<unknown>, rawFinalMessage: text, exit: 'ok' });
      if (attempt === 2) return finish({ envelope: null, rawFinalMessage: text, exit: 'invalid_output' });
      rmSync(sentinel, { force: true });
      await send(`${repairMessage(error)} Write it to the file ${sentinel}.`);
    }
  }

  async #waitFor(path: string, deadline: number, signal: AbortSignal): Promise<string | null> {
    const poll = this.#o.pollMs ?? 500;
    while (Date.now() < deadline && !signal.aborted) {
      if (existsSync(path)) {
        const text = readFileSync(path, 'utf8');
        // Written in one go by most agents; wait a beat for a partial write to finish.
        if (text.trim().endsWith('}')) return text;
      }
      await new Promise((r) => setTimeout(r, poll));
    }
    return null;
  }

  /** Opens the job's tmux session in this terminal (basset attach). Resolves when detached. */
  async attach(jobId: string): Promise<void> {
    const session = sessionName(jobId);
    await run(this.#tmux, ['has-session', '-t', session]).catch(() => {
      throw new Error(`no interactive session for job ${jobId} (it runs only while the job is running on this host)`);
    });
    await new Promise<void>((resolve, reject) => {
      const p = spawn(this.#tmux, ['attach-session', '-t', session], { stdio: 'inherit' });
      p.on('exit', () => resolve());
      p.on('error', reject);
    });
  }
}
