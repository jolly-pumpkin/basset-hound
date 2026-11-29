// Open-source plugins. Implementations are registered here as their milestones land
// (notifier-console, notifier-webhook, routes-openapi, routes-nextjs to come).
// tracker-local is the core's own board (no mirror), so it is not a plugin.
import { API_VERSION, definePlugin } from '@basset/plugin-api';
import { authFormLoginOptions, FormLogin } from './auth-form-login.ts';
import { createLocalEvidence, evidenceLocalOptions } from './evidence-local.ts';
import { createGithubTracker, trackerGithubOptions } from './tracker-github.ts';
import { codehostGithubOptions, createGithubCodeHost } from './codehost-github.ts';
import { createMailpitSink, sinkMailpitOptions } from './sink-mailpit.ts';

export { FormLogin, authFormLoginOptions } from './auth-form-login.ts';
export { LocalEvidence, evidenceLocalOptions, kindFor } from './evidence-local.ts';
export { MailpitSink, createMailpitSink, sinkMailpitOptions } from './sink-mailpit.ts';
export { APP_TOKEN_PERMISSIONS, GithubCodeHost, appJwt, codehostGithubOptions, createGithubCodeHost } from './codehost-github.ts';
export { GithubTracker, createGithubTracker, marker, trackerGithubOptions } from './tracker-github.ts';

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
    tracker: {
      'tracker-github': { options: trackerGithubOptions, create: createGithubTracker },
    },
    codeHost: {
      'codehost-github': { options: codehostGithubOptions, create: createGithubCodeHost },
    },
    messageSink: {
      'sink-mailpit': { options: sinkMailpitOptions, create: createMailpitSink },
    },
  },
});
