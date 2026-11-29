// Open-source plugins (technical design, "OSS plugins in v1").
// tracker-local is the core's own board (no mirror), so it is not a plugin.
import { API_VERSION, definePlugin } from '@basset/plugin-api';
import { authFormLoginOptions, FormLogin } from './auth-form-login.ts';
import { AuthRecipe, authRecipeOptions } from './auth-recipe.ts';
import { createLocalEvidence, evidenceLocalOptions } from './evidence-local.ts';
import { createGithubTracker, trackerGithubOptions } from './tracker-github.ts';
import { codehostGithubOptions, createGithubCodeHost } from './codehost-github.ts';
import { createMailpitSink, sinkMailpitOptions } from './sink-mailpit.ts';
import { createConsoleNotifier, notifierConsoleOptions } from './notifier-console.ts';
import { createWebhookNotifier, notifierWebhookOptions } from './notifier-webhook.ts';
import { createOpenapiRoutes, routesOpenapiOptions } from './routes-openapi.ts';
import { createNextjsRoutes, routesNextjsOptions } from './routes-nextjs.ts';

export { FormLogin, authFormLoginOptions } from './auth-form-login.ts';
export { AuthRecipe, authRecipeOptions, recipeKey, ROLES_KEY, type StoredRecipe } from './auth-recipe.ts';
export { LocalEvidence, evidenceLocalOptions, kindFor } from './evidence-local.ts';
export { MailpitSink, createMailpitSink, sinkMailpitOptions } from './sink-mailpit.ts';
export { APP_TOKEN_PERMISSIONS, GithubCodeHost, appJwt, codehostGithubOptions, createGithubCodeHost } from './codehost-github.ts';
export { ConsoleNotifier, createConsoleNotifier, notifierConsoleOptions } from './notifier-console.ts';
export { WebhookNotifier, createWebhookNotifier, notifierWebhookOptions } from './notifier-webhook.ts';
export { OpenapiRoutes, createOpenapiRoutes, openapiRoutes, routesOpenapiOptions } from './routes-openapi.ts';
export { NextjsRoutes, createNextjsRoutes, nextTemplate, routesNextjsOptions } from './routes-nextjs.ts';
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
      'auth-recipe': { options: authRecipeOptions, create: (o, ctx) => new AuthRecipe(o, ctx) },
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
    notifier: {
      'notifier-console': { options: notifierConsoleOptions, create: createConsoleNotifier },
      'notifier-webhook': { options: notifierWebhookOptions, create: createWebhookNotifier },
    },
    routeSource: {
      'routes-openapi': { options: routesOpenapiOptions, create: createOpenapiRoutes },
      'routes-nextjs': { options: routesNextjsOptions, create: createNextjsRoutes },
    },
  },
});
