// Sandbox egress, against a real Docker daemon. Runs when BASSET_DOCKER_TESTS=1 (the CI
// `sandbox` job, after building the images). A curl from inside a role container reaches the
// allowed host (a stand-in for Basset's MCP server) and fails for any other host.
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DockerSandbox, egressFor } from '../src/index.ts';

const enabled = process.env.BASSET_DOCKER_TESTS === '1';
const image = process.env.BASSET_SANDBOX_TEST_IMAGE; // default: the role's own image (basset/crawl)

describe.skipIf(!enabled)('docker sandbox egress', () => {
  let server: Server;
  let port = 0;
  let sandbox: DockerSandbox;
  const cwd = mkdtempSync(join(tmpdir(), 'basset-sbx-'));

  beforeAll(async () => {
    const probe = new DockerSandbox();
    const gw = await probe.hostGateway();
    server = createServer((_req, res) => res.end('mcp-ok'));
    await new Promise<void>((r) => server.listen(0, gw, r));
    port = (server.address() as AddressInfo).port;
    sandbox = new DockerSandbox({
      image, cpus: 1, memoryMb: 256,
      egress: (role) => egressFor(role as 'crawl_ui', { harness: 'claude-code', mcpHost: `host.docker.internal:${port}` }),
    });
    await sandbox.teardown();
  }, 120_000);

  afterAll(async () => {
    await sandbox?.teardown();
    server?.close();
  }, 120_000);

  async function inContainer(cmd: string, args: string[]) {
    const out: string[] = [];
    const p = sandbox.spawn({ cmd, args, cwd, env: {}, role: 'crawl_ui' }, (_s, l) => out.push(l));
    const exit = await p.exited;
    return { code: exit.code, out: out.join('\n') };
  }

  it('reaches the allowed host through the egress proxy', async () => {
    const r = await inContainer('curl', ['-sS', '-m', '20', `http://host.docker.internal:${port}/`]);
    expect(r.out).toContain('mcp-ok');
    expect(r.code).toBe(0);
  }, 120_000);

  it('cannot reach a non-allowed host through the proxy', async () => {
    const r = await inContainer('curl', ['-sS', '-m', '20', 'https://example.com/']);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/403|CONNECT/i);
  }, 120_000);

  it('cannot reach a non-allowed host directly either (internal network)', async () => {
    const r = await inContainer('curl', ['-sS', '-m', '10', '--noproxy', '*', 'https://example.com/']);
    expect(r.code).not.toBe(0);
  }, 120_000);

  it('runs as non-root with a read-only root filesystem and a writable workdir', async () => {
    const r = await inContainer('sh', ['-c', `id -u; touch /rootfs-write 2>&1 || echo RO; touch ${cwd}/ok && echo WD`]);
    expect(r.out.split('\n')[0]).toBe('10001');
    expect(r.out).toContain('RO');
    expect(r.out).toContain('WD');
  }, 120_000);
});
