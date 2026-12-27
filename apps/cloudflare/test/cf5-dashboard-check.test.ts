// Task 015 CF-5 exit criterion (design §5.2 "CF-5 Dashboard": port of dashboard-check): the Rental
// Operations Console on Workers (local Miniflare, MOCK only, stub IdP) with a real headless Chromium,
// Gates D1–D7. Same gates as apps/e2e/test/p1b-dashboard.test.ts; differences are listed in
// fixtures/cf5-dashboard-check.ts. Needs Playwright's Chromium (`npx playwright install --with-deps
// chromium`, as in CI); without it the test FAILS at the browser launch, after the HTTP-level gates.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { runCfDashboardCheck } from "./fixtures/cf5-dashboard-check.ts";

describe("Task 015 CF-5: dashboard-check on Workers (Miniflare)", () => {
  test("D1–D7: data integrity, composition, failures, payment honesty, zero side effects, security, visual", {
    timeout: 240_000,
  }, async () => {
    const r = await runCfDashboardCheck({ label: "ci" });
    const gates = r.transcript.gates as Record<string, string>;
    assert.equal(Object.keys(gates).length, 7, JSON.stringify(gates));
    for (const [k, v] of Object.entries(gates)) assert.equal(v, "PASS", k);
  });
});
