import { describe, expect, it } from 'vitest';
import { API_VERSION } from '@basset/plugin-api';
import plugin from '../src/index.ts';

describe('@basset/plugins-oss', () => {
  it('targets the current plugin-api major', () => {
    expect(plugin.name).toBe('@basset/plugins-oss');
    expect(plugin.apiVersion).toBe(API_VERSION);
  });
});
