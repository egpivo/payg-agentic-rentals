// Task 011 Phase 1C: Claude Code + Codex integration gates C1–C5 (MOCK, 127.0.0.1 only).
import assert from "node:assert/strict";
import { test } from "node:test";
import { cliAvailable, runCleanInstallCheck } from "../src/clean-install-check.ts";
import { runIntegrationCheck } from "../src/integration-check.ts";

test("Task 011 Phase 1C: one plugin for Claude Code and Codex over the existing MCP server", { timeout: 115_000 }, async () => {
  const r = await runIntegrationCheck();
  assert.equal(Object.keys(r.gates).length, 7);
  assert.ok(Object.values(r.gates).every((g) => g === "PASS"));
});

const clis = cliAvailable("claude") && cliAvailable("codex");
test("Task 011 Phase 1C C6a: clean HOME install with the real claude and codex CLIs, PAYG runs from the installed copies", {
  timeout: 115_000,
  skip: clis ? false : "claude and codex CLIs are not installed here (validated locally; see docs/integrations/README.md)",
}, async () => {
  const r = await runCleanInstallCheck();
  assert.equal(r.steps.length, 4);
});
