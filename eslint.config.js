// Lint = the package dependency rule from the technical design, enforced on imports:
//   plugin-api depends on nothing; plugins-* depend only on plugin-api;
//   core depends on everything except cli and review-ui.
// Packages import each other by name only, never by relative path.
import tseslint from 'typescript-eslint';

const crossPackageRelative = {
  regex: '^(\\.\\./)+(packages/)?(plugin-api|core|cli|mcp-server|harness|browser|notify|plugins-oss|review-ui)/',
  message: 'Import other packages by name (@basset/<pkg>), not by relative path.',
};

export const boundaryRules = [
  {
    files: ['packages/plugin-api/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [
        { regex: '^@basset/', message: 'plugin-api depends on nothing.' }, crossPackageRelative] }],
    },
  },
  {
    files: ['packages/plugins-*/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [
        { regex: '^@basset/(?!plugin-api(/testing)?$)', message: 'plugins depend only on @basset/plugin-api.' },
        crossPackageRelative] }],
    },
  },
  {
    files: ['packages/core/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [
        { regex: '^@basset/(cli|review-ui)$', message: 'core must not depend on cli or review-ui.' },
        crossPackageRelative] }],
    },
  },
  {
    files: ['packages/{cli,mcp-server,harness,browser,notify,review-ui}/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [crossPackageRelative] }] },
  },
];

export default [
  { ignores: ['**/node_modules/**', '**/.next/**', 'fixtures/**', 'conformance/fixtures/**', '**/*.d.ts'] },
  {
    files: ['**/*.ts'],
    languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: { 'no-debugger': 'error', 'no-var': 'error', 'prefer-const': 'error' },
  },
  ...boundaryRules,
];
