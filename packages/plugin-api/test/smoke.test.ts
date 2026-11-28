import { describe, expect, it } from 'vitest';
import { API_VERSION, definePlugin, TICKET_STATES, z } from '../src/index.ts';

describe('@basset/plugin-api', () => {
  it('exports the ticket states and definePlugin', () => {
    expect(TICKET_STATES).toHaveLength(10);
    const p = definePlugin({
      name: 'example',
      apiVersion: API_VERSION,
      provides: {
        notifier: {
          'notifier-null': { options: z.object({}), create: () => ({ post: async () => {} }) },
        },
      },
    });
    expect(Object.keys(p.provides.notifier ?? {})).toEqual(['notifier-null']);
  });
});
