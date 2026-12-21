// Task 011.0 (PR #22 final review): exact semantics of the `mcp:journal` settlement label.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MOCK_SIGNER_ID, settlementLabel } from "../src/cli/settlement-label.ts";

const mockSig = { signerId: MOCK_SIGNER_ID };
const confirmed = { code: "CONFIRMED", evidence: "provider:rnt_abc" };

describe("mcp:journal settlement label", () => {
  test('"mock" only for a confirmed mock-signed payment with provider evidence', () => {
    assert.equal(settlementLabel({ state: "confirmed", signature: mockSig, outcome: confirmed }), "mock");
  });

  test("pending mock-signed payments are mock_pending, never mock", () => {
    for (const state of ["signed", "submitted", "unknown"])
      assert.equal(settlementLabel({ state, signature: mockSig, outcome: null }), "mock_pending", state);
  });

  test('"none" for never-signed and rejected payments (no settlement implied)', () => {
    for (const state of ["proposed", "authorized"]) assert.equal(settlementLabel({ state, signature: null }), "none", state);
    assert.equal(
      settlementLabel({ state: "rejected", signature: null, outcome: { code: "POLICY_DENIED", evidence: "POLICY_MISSING" } }),
      "none",
    );
    // rejected after signing (definitive refusal): still nothing settled
    assert.equal(settlementLabel({ state: "rejected", signature: mockSig, outcome: { code: "PAYMENT_REFUSED", evidence: null } }), "none");
  });

  test("a confirmed record without provider evidence is never upgraded to mock", () => {
    for (const outcome of [
      null,
      { code: "CONFIRMED", evidence: null },
      { code: "CONFIRMED", evidence: "chain:123" },
      { code: "OTHER", evidence: "provider:x" },
    ])
      assert.equal(settlementLabel({ state: "confirmed", signature: mockSig, outcome }), "unlabeled", JSON.stringify(outcome));
  });

  test('"unlabeled" for any other signer (historical / non-mock), in every state', () => {
    for (const signerId of ["mock", "keystore-testnet", "", null])
      for (const state of ["signed", "submitted", "unknown", "confirmed"])
        assert.equal(settlementLabel({ state, signature: { signerId }, outcome: confirmed }), "unlabeled", `${signerId}/${state}`);
  });
});
