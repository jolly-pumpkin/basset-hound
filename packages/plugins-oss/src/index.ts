// Open-source plugins. Implementations are registered here as their milestones land
// (tracker-local, tracker-github, codehost-github, notifier-console, notifier-webhook,
// evidence-local, auth-form-login, routes-openapi, routes-nextjs).
import { API_VERSION, definePlugin } from '@basset/plugin-api';
import { authFormLoginOptions, FormLogin } from './auth-form-login.ts';
import { createLocalEvidence, evidenceLocalOptions } from './evidence-local.ts';

export { FormLogin, authFormLoginOptions } from './auth-form-login.ts';
export { LocalEvidence, evidenceLocalOptions, kindFor } from './evidence-local.ts';

export default definePlugin({
  name: '@basset/plugins-oss',
  apiVersion: API_VERSION,
  provides: {
    evidence: {
      'evidence-local': { options: evidenceLocalOptions, create: createLocalEvidence },
    },
    auth: {
      'auth-form-login': { options: authFormLoginOptions, create: (o) => new FormLogin(o) },
    },
  },
});
