import { existsSync, readFileSync, utimesSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { API_VERSION, definePlugin, z } from '@basset/plugin-api';
import { ConfigError, PluginRegistry, PluginTimeoutError, withTimeouts } from '../src/index.ts';
import { testContext, tmpDir } from './helpers.ts';

const ctx = testContext({ plugins_network: { 'notifier-x': ['hooks.example.test'] } });
const t = tmpDir();
afterAll(() => { ctx.cleanup(); t.cleanup(); });

describe('plugin loader', () => {
  it('loads @basset/plugins-oss from config and creates evidence-local with validated options', async () => {
    const reg = await new PluginRegistry(ctx.config, { db: ctx.db, baseDir: t.dir }).loadAll();
    expect(reg.ids('evidence')).toContain('evidence-local');
    expect(reg.ids('auth')).toContain('auth-form-login');
    const ev = await reg.create('evidence', 'evidence-local', { dir: './ev' });
    const ref = await ev.put('R1', 'shot_1.png', Buffer.from('png'), 'image/png');
    expect(ref.kind).toBe('screenshot');
    const path = fileURLToPath(ref.uri);
    expect(path.startsWith(t.dir)).toBe(true);
    expect((await ev.get(ref.uri)).toString()).toBe('png');
    await expect(ev.get('file:///etc/passwd')).rejects.toThrow(/outside/);
    utimesSync(path, new Date(0), new Date(0));
    expect(readFileSync(path, 'utf8')).toBe('png');
    expect(await ev.purgeOlderThan(new Date(1000))).toBe(1);
    expect(existsSync(path)).toBe(false);
    await expect(reg.create('evidence', 'evidence-local', { dir: 3 })).rejects.toThrow(ConfigError);
    await expect(reg.create('evidence', 'nope')).rejects.toThrow(/No evidence plugin 'nope'/);
  });

  it('refuses a plugin built for another plugin-api major', () => {
    const reg = new PluginRegistry(ctx.config);
    expect(() => reg.add({ name: 'old', apiVersion: API_VERSION + 1, provides: {} })).toThrow(/needs v1/);
  });

  it('gives plugins a host-restricted fetch and a namespaced kv', async () => {
    const reg = new PluginRegistry(ctx.config, { db: ctx.db });
    const c = reg.context('notifier-x', { url: 'https://api.example.test/hook' });
    await expect(c.fetch('https://evil.example.test/')).rejects.toThrow(/may not fetch/);
    await c.kv.set('cursor', '42');
    expect(await c.kv.get('cursor')).toBe('42');
    expect(ctx.db.repos.settings.get('plugin:notifier-x:cursor')).toBe('42');
  });

  it('times out slow plugin calls', async () => {
    const slow = withTimeouts({ post: () => new Promise(() => {}) }, 'notifier', 20);
    await expect(slow.post()).rejects.toThrow(PluginTimeoutError);
    const reg = new PluginRegistry(ctx.config).add(definePlugin({ name: 'p', apiVersion: API_VERSION, provides: {
      notifier: { n: { options: z.object({}), create: () => ({ post: () => new Promise<void>(() => {}) }) } } } }));
    const n = await reg.create('notifier', 'n', {}, 20);
    await expect(n.post({ level: 'info', text: 'x' })).rejects.toThrow(/timed out/);
  });
});
