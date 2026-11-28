// Open-source plugins. Implementations are registered here as their milestones land
// (tracker-local, tracker-github, codehost-github, notifier-console, notifier-webhook,
// evidence-local, auth-form-login, routes-openapi, routes-nextjs).
import { API_VERSION, definePlugin } from '@basset/plugin-api';

export default definePlugin({
  name: '@basset/plugins-oss',
  apiVersion: API_VERSION,
  provides: {},
});
