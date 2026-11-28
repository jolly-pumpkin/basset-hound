import { describe, expect, it } from 'vitest';
import { createLogger, createRedactor, REDACTED, sha256, ulid } from '../src/index.ts';

describe('redaction', () => {
  it('masks loaded secret values and common token patterns', () => {
    const r = createRedactor(['s3cret-value', 'pa"ss']);
    expect(r('password is s3cret-value!')).toBe(`password is ${REDACTED}!`);
    expect(r(JSON.stringify({ p: 'pa"ss' }))).toBe(`{"p":"${REDACTED}"}`);
    expect(r('token ghp_' + 'a'.repeat(36))).toBe(`token ${REDACTED}`);
    expect(r('Authorization: Bearer abcdefghijklmnop')).toBe(`Authorization: ${REDACTED}`);
    expect(r('nothing to hide')).toBe('nothing to hide');
  });

  it('the logger never writes a secret', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'info', secrets: ['top-secret-123'], destination: { write: (s: string) => lines.push(s) } });
    log.info({ password: 'top-secret-123', nested: { v: 'x top-secret-123 y' } }, 'login with top-secret-123');
    expect(lines.join('')).not.toContain('top-secret-123');
    expect(JSON.parse(lines[0]!)).toMatchObject({ password: REDACTED, msg: `login with ${REDACTED}` });
  });
});

describe('ids', () => {
  it('ULIDs are 26 chars, unique and sort by time', () => {
    const ids = Array.from({ length: 1000 }, () => ulid());
    expect(new Set(ids).size).toBe(1000);
    expect([...ids].sort()).toEqual(ids);
    expect(ids[0]).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(ulid(0) < ulid(Date.now())).toBe(true);
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
