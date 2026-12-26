// Build-time constant (Task 015 CF-2): true only in the Miniflare test build (`build.ts`,
// `testBuild: true`); false in every other bundle, so test-only code is dead-code eliminated.
declare const __PAYG_TEST_BUILD__: boolean;
