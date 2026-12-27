// Task 015 CF-5: the settlement label of the hosted MCP's persistent MOCK key (CF-4,
// runtime/persistent-mock-signing.ts). Found by the Workers port of dashboard-check (Gate D4, payment
// honesty): a confirmed, provider-evidenced payment signed by "mock-persistent" was labeled
// "unlabeled". It is a MOCK signer like the Node runtime's ephemeral key and gets exactly the same
// rules: "mock" only when confirmed with provider evidence, never upgraded otherwise.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { MOCK_SIGNER_ID, PERSISTENT_MOCK_SIGNER_ID, settlementLabel } from "../src/cli/settlement-label.ts";
import { Redactor } from "../src/log.ts";
import { PersistentMockSigningBackend } from "../src/runtime/persistent-mock-signing.ts";

const sig = { signerId: PERSISTENT_MOCK_SIGNER_ID };
const confirmed = { code: "CONFIRMED", evidence: "provider:rnt_abc" };

describe("settlement label: the hosted MCP's persistent MOCK signer", () => {
  test("the constant is the backend's signer id", () => {
    let sealed: string | null = null;
    const b = new PersistentMockSigningBackend({
      slot: { read: () => sealed, write: (s) => (sealed = s) },
      sealKey: randomBytes(32),
      aad: "test",
      redactor: new Redactor(),
    });
    assert.equal(b.id, PERSISTENT_MOCK_SIGNER_ID);
    assert.notEqual(PERSISTENT_MOCK_SIGNER_ID, MOCK_SIGNER_ID);
  });

  test('"mock" only for a confirmed payment with provider evidence; pending is mock_pending', () => {
    assert.equal(settlementLabel({ state: "confirmed", signature: sig, outcome: confirmed }), "mock");
    for (const state of ["signed", "submitted", "unknown"])
      assert.equal(settlementLabel({ state, signature: sig, outcome: null }), "mock_pending", state);
  });

  test("never upgraded without provider evidence; rejected is none", () => {
    for (const outcome of [null, { code: "CONFIRMED", evidence: null }, { code: "CONFIRMED", evidence: "chain:1" }])
      assert.equal(settlementLabel({ state: "confirmed", signature: sig, outcome }), "unlabeled", JSON.stringify(outcome));
    assert.equal(settlementLabel({ state: "rejected", signature: sig, outcome: { code: "PAYMENT_REFUSED", evidence: null } }), "none");
  });

  test("look-alike signer ids stay unlabeled", () => {
    for (const signerId of ["mock-persistent ", "Mock-Persistent", "mock-persistent:x", "keystore:mock-persistent"])
      assert.notEqual(settlementLabel({ state: "confirmed", signature: { signerId }, outcome: confirmed }), "mock", signerId);
  });
});
