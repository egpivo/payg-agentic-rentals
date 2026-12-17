import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  computeExpiry,
  decideActivation,
  decideRenewal,
  isAccessValid,
  isDefinitivelyAbsent,
  isOccupying,
  lazyTransition,
  priceFor,
  type Resource,
} from "../src/index.ts";

const resource: Resource = {
  resourceId: "dev-scope-01",
  type: "test-equipment",
  title: "t",
  exclusive: true,
  available: true,
  pricing: [{ durationSec: 300, amount: "50000" }],
  asset: { network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe", asaId: "10458941", decimals: 6 },
  payTo: "X",
  holdSec: 90,
  refundPolicy: "none",
  operations: ["measure"],
};

describe("computeExpiry", () => {
  test("extends from current expiry when still in the future", () => assert.equal(computeExpiry(1300, 1100, 300), 1600));
  test("starts from now when expired or absent", () => {
    assert.equal(computeExpiry(1000, 1100, 300), 1400);
    assert.equal(computeExpiry(null, 1100, 300), 1400);
  });
  test("never shortens paid time (property over a grid)", () => {
    for (let cur = 0; cur < 3000; cur += 97)
      for (let now = 0; now < 3000; now += 89)
        for (const d of [1, 60, 300]) {
          const out = computeExpiry(cur, now, d);
          assert.ok(out >= cur + d || out === now + d);
          assert.ok(out > cur && out > now);
        }
  });
  test("rejects zero and negative durations", () => {
    assert.throws(() => computeExpiry(null, 0, 0), /INVALID_DURATION|positive/);
    assert.throws(() => computeExpiry(null, 0, -5));
  });
});

describe("pricing", () => {
  test("integer base units, no floats", () => assert.equal(priceFor(resource, 300), 50000n));
  test("zero-duration exclusive rental is invalid", () =>
    assert.throws(
      () => priceFor(resource, 0),
      (e: any) => e.code === "INVALID_DURATION",
    ));
  test("unknown duration is invalid", () =>
    assert.throws(
      () => priceFor(resource, 301),
      (e: any) => e.code === "INVALID_DURATION",
    ));
});

describe("occupancy and lazy transitions", () => {
  test("HELD occupies until holdUntil, SETTLING/UNKNOWN always, ACTIVE until exclusiveUntil", () => {
    assert.equal(isOccupying({ state: "HELD", holdUntil: 100, exclusiveUntil: null }, 99), true);
    assert.equal(isOccupying({ state: "HELD", holdUntil: 100, exclusiveUntil: null }, 100), false);
    assert.equal(isOccupying({ state: "SETTLING", holdUntil: 0, exclusiveUntil: null }, 1e9), true);
    assert.equal(isOccupying({ state: "UNKNOWN", holdUntil: 0, exclusiveUntil: null }, 1e9), true);
    assert.equal(isOccupying({ state: "ACTIVE", holdUntil: 0, exclusiveUntil: 500 }, 499), true);
    assert.equal(isOccupying({ state: "ACTIVE", holdUntil: 0, exclusiveUntil: 500 }, 500), false);
    assert.equal(isOccupying({ state: "ENDED", holdUntil: 0, exclusiveUntil: 500 }, 1), false);
  });
  test("lazy transitions", () => {
    assert.deepEqual(lazyTransition({ state: "HELD", holdUntil: 10, exclusiveUntil: null }, 10), {
      state: "EXPIRED",
      endReason: "hold_expired",
    });
    assert.deepEqual(lazyTransition({ state: "ACTIVE", holdUntil: 0, exclusiveUntil: 20 }, 20), { state: "ENDED", endReason: "expired" });
    assert.equal(lazyTransition({ state: "UNKNOWN", holdUntil: 0, exclusiveUntil: null }, 1e9), null);
  });

  test("an unresolved renewal defers the end and keeps occupancy, but not access", () => {
    const r = { state: "ACTIVE" as const, holdUntil: 0, exclusiveUntil: 20 };
    assert.equal(lazyTransition(r, 25, true), null);
    assert.equal(isOccupying(r, 25, true), true);
    assert.equal(isOccupying(r, 25, false), false);
    assert.deepEqual(isAccessValid({ revokedAt: null, resourceId: "x" }, { ...r, resourceId: "x" }, "x", 25), {
      ok: false,
      reason: "expired",
    });
  });
});

describe("access validity", () => {
  const tok = { revokedAt: null, resourceId: "r1" };
  const rental = { state: "ACTIVE" as const, exclusiveUntil: 100, resourceId: "r1" };
  test("valid strictly before exclusiveUntil", () => {
    assert.deepEqual(isAccessValid(tok, rental, "r1", 99), { ok: true });
    assert.deepEqual(isAccessValid(tok, rental, "r1", 100), { ok: false, reason: "expired" });
  });
  test("revoked, inactive, wrong resource", () => {
    assert.equal((isAccessValid({ ...tok, revokedAt: 5 }, rental, "r1", 1) as any).reason, "revoked");
    assert.equal((isAccessValid(tok, { ...rental, state: "ENDED" }, "r1", 1) as any).reason, "not_active");
    assert.equal((isAccessValid(tok, rental, "r2", 1) as any).reason, "wrong_resource");
  });
});

describe("payment decisions", () => {
  test("activation: clock starts at settlement; late settlement is refund_due", () => {
    assert.deepEqual(decideActivation({ holdUntil: 100, durationSec: 300 }, 90), { outcome: "activate", exclusiveUntil: 390 });
    assert.deepEqual(decideActivation({ holdUntil: 100, durationSec: 300 }, 99), { outcome: "activate", exclusiveUntil: 399 });
    assert.deepEqual(decideActivation({ holdUntil: 100, durationSec: 300 }, 100), { outcome: "refund_due" }); // exactly at holdUntil
    assert.deepEqual(decideActivation({ holdUntil: 100, durationSec: 300 }, 101), { outcome: "refund_due" });
  });
  test("renewal extends from current expiry; refund_due if not active or expired", () => {
    assert.deepEqual(decideRenewal({ state: "ACTIVE", exclusiveUntil: 500 }, { durationSec: 300 }, 400), {
      outcome: "apply",
      previousUntil: 500,
      newUntil: 800,
    });
    assert.deepEqual(decideRenewal({ state: "ACTIVE", exclusiveUntil: 500 }, { durationSec: 300 }, 500), { outcome: "refund_due" });
    assert.deepEqual(decideRenewal({ state: "ENDED", exclusiveUntil: 500 }, { durationSec: 300 }, 400), { outcome: "refund_due" });
  });
  test("definitive absence needs lastValid passed on node and indexer and a not_found lookup", () => {
    const base = { lastValid: 100, lookup: "not_found" as const, nodeRound: 101, indexerRound: 101 };
    assert.equal(isDefinitivelyAbsent(base), true);
    assert.equal(isDefinitivelyAbsent({ ...base, nodeRound: 100 }), false);
    assert.equal(isDefinitivelyAbsent({ ...base, indexerRound: 99 }), false);
    assert.equal(isDefinitivelyAbsent({ ...base, lookup: "error" }), false);
    assert.equal(isDefinitivelyAbsent({ ...base, lookup: "found" }), false);
  });
});
