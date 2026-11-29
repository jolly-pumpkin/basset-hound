// @basset/plugin-api/testing: contract suites plugin authors run in their own CI (technical design,
// "Plugin API": contract tests). The OSS plugins pass the same suites. Suites are written against
// Vitest's API (bun test runs them too); vitest is a peer dependency of this entry point only.
export { describeTrackerContract, type TrackerHarness } from './tracker.ts';
export { describeMessageSinkContract, type MessageSinkHarness } from './message-sink.ts';
export { describeCodeHostContract, type CodeHostHarness } from './codehost.ts';
export { describeNotifierContract, type NotifierHarness } from './notifier.ts';
export { describeRouteSourceContract, type RouteSourceHarness } from './route-source.ts';
