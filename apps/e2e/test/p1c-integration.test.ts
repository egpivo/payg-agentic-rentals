// Task 011 Phase 1C: Claude Code + Codex integration gates C1–C5 (MOCK, 127.0.0.1 only).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cliAvailable, runCleanInstallCheck } from "../src/clean-install-check.ts";
import { runIntegrationCheck } from "../src/integration-check.ts";
import { AGENT_HOLDS, agentTopology } from "../src/payg.ts";
import { DEFAULT_TOPOLOGY, ROOT } from "../src/topology.ts";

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

test("Task 011 Phase 1C: agent-paced holds are a payg:up-only copy that changes nothing but holdSec", () => {
  const dir = mkdtempSync(join(tmpdir(), "payg-holds-"));
  try {
    const file = agentTopology(dir);
    const agent = JSON.parse(readFileSync(file, "utf8"));
    const demo = JSON.parse(readFileSync(DEFAULT_TOPOLOGY, "utf8"));
    const strip = (c: any) => JSON.parse(JSON.stringify(c, (k, v) => (k === "holdSec" ? undefined : v)));
    const holds: Record<string, number[]> = {};
    for (const kind of ["primitives", "composites"] as const)
      demo[kind].forEach((orig: string, i: number) => {
        const a = JSON.parse(readFileSync(agent[kind][i], "utf8"));
        const o = JSON.parse(readFileSync(join(ROOT, orig), "utf8"));
        // Same providers, prices, durations, components, settlement and payTo: only holdSec differs.
        assert.deepEqual(strip(a), strip(o), `${orig}: only holdSec changes`);
        holds[a.providerId] = (a.catalog ?? a.resources).map((r: any) => r.holdSec);
      });
    assert.deepEqual(
      { ...agent, primitives: [], composites: [] },
      { ...demo, primitives: [], composites: [] },
      "topology otherwise identical",
    );
    // The scripted demo keeps its own holds (the copies are written elsewhere; originals untouched).
    const campaign = JSON.parse(readFileSync(join(ROOT, "config/composites/media-campaign.example.json"), "utf8"));
    assert.equal(campaign.resources[0].holdSec, 25);
    // Nesting: each composite hold fits inside its components' holds minus its margins.
    assert.equal(holds["media-campaign"][0], AGENT_HOLDS.compositeSec["media-campaign"]);
    assert.equal(holds["event-production"][0], AGENT_HOLDS.compositeSec["event-production"]);
    assert.ok(holds["media-campaign"][0] < holds["event-production"][0]);
    for (const id of ["venue-provider", "av-provider", "livestream-provider", "ads-provider"])
      assert.ok(
        holds[id].every((h) => h === AGENT_HOLDS.primitiveSec && h > holds["event-production"][0]),
        id,
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
