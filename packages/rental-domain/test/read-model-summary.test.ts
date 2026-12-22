// Task 011 Phase 1C: provider counts in the composition summary (used by the MCP tool and the dashboard).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type CompositionNode, summarize } from "../src/index.ts";

const node = (path: string, kind: "primitive" | "composite", providerId: string | null, children: CompositionNode[] = []) =>
  ({ path, kind, providerId, children, rentalStatus: "ACTIVE", freshness: "LIVE", acquisition: "ACQUIRED" }) as unknown as CompositionNode;

test("summary counts distinct providers by kind, the root included", () => {
  const root = node("", "composite", "campaign", [
    node("event", "composite", "event", [
      node("event/venue", "primitive", "venue"),
      node("event/av", "primitive", "av"),
      node("event/livestream", "primitive", "livestream"),
    ]),
    node("ads", "primitive", "ads"),
  ]);
  assert.deepEqual(summarize(root).providers, { total: 6, composite: 2, primitive: 4, unidentified: 0 });
  assert.equal(summarize(root).leaves, 4);
});

test("the same provider is counted once; unknown providers are reported, not guessed", () => {
  const root = node("", "composite", null, [node("a", "primitive", "p1"), node("b", "primitive", "p1"), node("c", "primitive", null)]);
  assert.deepEqual(summarize(root).providers, { total: 1, composite: 0, primitive: 1, unidentified: 2 });
});
