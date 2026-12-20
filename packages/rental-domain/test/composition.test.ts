import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  advanceObligation,
  assertManifestBinding,
  COMPOSITE_EVENT_TYPES,
  COMPOSITE_STATES,
  type ComponentHolding,
  type ComponentRef,
  type CompositeEvent,
  type CompositeRental,
  type CompositeState,
  type CompositionManifest,
  canonicalManifest,
  componentKey,
  componentRefFor,
  componentReleaseStatus,
  compositeTimes,
  customerRefundStatus,
  DomainError,
  isBacked,
  isCompositeAccessValid,
  isCompositeResource,
  isTimeNested,
  manifestId,
  mergeObligations,
  obligationsOnComponentFailure,
  obligationsOnRefusal,
  obligationsOnRelease,
  openComposite,
  openObligations,
  priceFor,
  projectState,
  providerIdentityKey,
  providerIdOf,
  type Resource,
  refundLiability,
  routeDecision,
  TERMINAL_COMPOSITE_STATES,
  type TimeMargins,
  toCompositeResource,
  toRentalView,
  transition,
  U64_MAX,
  type ValidationContext,
  validateManifest,
} from "../src/index.ts";

// Small seeded PRNG (mulberry32): deterministic property tests without dependencies.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));

const ADDR = (c: string) => c.repeat(58);
const P = (n: string) => providerIdOf(`https://${n}.example`, ADDR("A"));
const SELF = P("composite");
const CTX = { settleSafetySec: 10, activationBudgetSec: 20 };
const MARGINS: TimeMargins = { settleSafetySec: 10, activationBudgetSec: 20, skewSec: 5 };
const OBS = 15;

function leaf(provider: string, resourceId: string, amount = "1000", role = "r"): ComponentRef {
  return {
    providerId: P(provider),
    resourceId,
    role,
    quote: { durationSec: 300, amount, holdSec: 90, payTo: ADDR("B"), resaleAllowed: true },
    declared: { depth: 0, compositionPath: [] },
  };
}
function manifest(over: Partial<CompositionManifest> = {}): CompositionManifest {
  return {
    version: 1,
    providerId: SELF,
    resourceId: "bundle-1",
    components: [leaf("p1", "res-a"), leaf("p2", "res-b"), leaf("p3", "res-c")],
    price: "3500",
    durationSec: 300,
    settlement: "back_to_back",
    ...over,
  };
}
const codes = (m: CompositionManifest, ctx: ValidationContext = CTX) => {
  const v = validateManifest(m, ctx);
  return v.ok ? [] : v.errors.map((e) => e.code);
};

const NOW = 1_000;
function holding(i: number, over: Partial<ComponentHolding> = {}): ComponentHolding {
  return {
    key: `k${i}`,
    requestId: `req-${i}`,
    rentalId: `cr-${i}`,
    observed: { state: "HELD", holdUntil: NOW + 90, exclusiveUntil: null, at: NOW },
    paymentRef: null,
    paymentStatus: "none",
    ...over,
  };
}
function heldRental(n = 3): CompositeRental {
  return openComposite(
    { rentalId: "R1", manifestId: "m", price: "3500", components: Array.from({ length: n }, (_, i) => holding(i)) },
    { refusedKeys: [] },
    NOW,
    MARGINS,
  );
}
function activeComponents(r: CompositeRental, at: number, until = at + 400): CompositeRental {
  return {
    ...r,
    components: r.components.map((c) => ({
      ...c,
      paymentRef: `pay-${c.key}`,
      paymentStatus: "confirmed",
      observed: { state: "ACTIVE", holdUntil: null, exclusiveUntil: until, at },
    })),
  };
}
function acquiring(): CompositeRental {
  let r = heldRental();
  r = transition(r, { type: "CUSTOMER_PAYMENT_VERIFIED", txId: "TX1", preflightPassed: true, holdsValid: true }, NOW + 1);
  return transition(r, { type: "CUSTOMER_PAYMENT_CONFIRMED", holdsValid: true }, NOW + 2);
}
function active(): CompositeRental {
  const r = activeComponents(acquiring(), NOW + 10);
  return transition(r, { type: "BACKING_OBSERVED", obsWindow: OBS, margins: MARGINS, durationSec: 300 }, NOW + 10);
}
const throwsCode = (fn: () => unknown, code: string) => assert.throws(fn, (e: unknown) => e instanceof DomainError && e.code === code);

describe("Manifest validity", () => {
  test("a valid three-component manifest passes", () => assert.deepEqual(validateManifest(manifest(), CTX), { ok: true }));

  const single: [string, CompositionManifest, string][] = [
    ["version", { ...manifest(), version: 2 as 1 }, "INVALID_VERSION"],
    ["settlement", { ...manifest(), settlement: "pool" as "back_to_back" }, "INVALID_SETTLEMENT"],
    ["no components", manifest({ components: [], price: "0" }), "COMPONENT_COUNT"],
    [
      "too many components",
      manifest({ components: Array.from({ length: 9 }, (_, i) => leaf(`p${i}`, "x", "1")), price: "9" }),
      "COMPONENT_COUNT",
    ],
    [
      "duplicate",
      manifest({ components: [leaf("p1", "res-a"), leaf("p1", "res-a", "1000", "other")], price: "2000" }),
      "DUPLICATE_COMPONENT",
    ],
    ["self reference", manifest({ components: [{ ...leaf("p1", "a"), providerId: SELF }], price: "1000" }), "SELF_REFERENCE"],
    [
      "depth",
      manifest({ components: [{ ...leaf("p1", "a"), declared: { depth: 2, compositionPath: [P("p1")] } }], price: "1000" }),
      "DEPTH_EXCEEDED",
    ],
    [
      "leaves",
      manifest({ components: [{ ...leaf("p1", "a"), declared: { depth: 1, compositionPath: [P("p1")], leaves: 17 } }], price: "1000" }),
      "LEAVES_EXCEEDED",
    ],
    [
      "cycle",
      manifest({ components: [{ ...leaf("p1", "a"), declared: { depth: 1, compositionPath: [P("p1"), SELF] } }], price: "1000" }),
      "CYCLE",
    ],
    ["price below cost", manifest({ price: "2999" }), "PRICE_BELOW_COST"],
    ["amount format", manifest({ components: [leaf("p1", "a", "01")], price: "1000" }), "INVALID_AMOUNT"],
    ["duration not covered", manifest({ durationSec: 301 }), "DURATION_NOT_COVERED"],
    [
      "payTo syntax",
      manifest({ components: [{ ...leaf("p1", "a"), quote: { ...leaf("p1", "a").quote, payTo: "nope" } }], price: "1000" }),
      "INVALID_PAYTO",
    ],
  ];
  for (const [name, m, code] of single) {
    test(`fails alone: ${name} → ${code}`, () => {
      const got = new Set(codes(m));
      // an unverified nested declaration is additionally refused (item a)
      if (m.components.some((c) => c.declared.depth > 0)) assert.ok(got.delete("NESTED_UNVERIFIED"));
      assert.deepEqual([...got], [code]);
    });
  }
  test("fails alone: hold infeasible", () =>
    assert.deepEqual(codes(manifest(), { settleSafetySec: 60, activationBudgetSec: 30 }), ["HOLD_INFEASIBLE"]));
  test("collects all errors", () => {
    const m = { ...manifest({ price: "1", durationSec: 999 }), version: 3 as 1, settlement: "x" as "back_to_back" };
    const c: string[] = codes(m);
    for (const code of ["INVALID_VERSION", "INVALID_SETTLEMENT", "PRICE_BELOW_COST", "DURATION_NOT_COVERED"])
      assert.ok(c.includes(code), code);
  });
  test("limits are configuration: a stricter limit refuses what the default allows", () => {
    const v = validateManifest(manifest(), { ...CTX, limits: { maxDepth: 2, maxComponents: 2, maxLeaves: 16 } });
    assert.equal(v.ok, false);
  });
});

describe("Identity", () => {
  test("same resourceId under two providers → two keys", () =>
    assert.notEqual(componentKey(leaf("p1", "x")), componentKey(leaf("p2", "x"))));
  test("same pair under two roles → duplicate", () =>
    assert.equal(componentKey(leaf("p1", "x", "1", "a")), componentKey(leaf("p1", "x", "1", "b"))));
  test("URL normalization variants → same providerId", () => {
    const want = providerIdOf("https://host.example", ADDR("A"));
    for (const u of ["HTTPS://Host.Example/", "https://host.example:443", "https://host.example/?q=1#f", "https://HOST.example//"]) {
      assert.equal(providerIdOf(u, ADDR("A")), want, u);
    }
    assert.notEqual(providerIdOf("https://host.example:8443", ADDR("A")), want);
  });
  test("different payTo → different providerId", () =>
    assert.notEqual(providerIdOf("https://h.example", ADDR("A")), providerIdOf("https://h.example", ADDR("C"))));
  test("invalid URL refused", () => throwsCode(() => providerIdOf("not a url", ADDR("A")), "INVALID_PROVIDER_URL"));
});

describe("Immutability (M1)", () => {
  test("manifestId stable under component reordering", () => {
    const m = manifest();
    const rev = { ...m, components: [...m.components].reverse() };
    assert.equal(manifestId(m), manifestId(rev));
    assert.deepEqual(canonicalManifest(rev), canonicalManifest(m));
  });
  test("property: any single-field mutation changes the id", () => {
    const r = rng(42);
    const base = manifest();
    const id0 = manifestId(base);
    const mutations: ((m: CompositionManifest) => void)[] = [
      (m) => {
        m.price = (BigInt(m.price) + 1n).toString();
      },
      (m) => {
        m.durationSec += 1;
      },
      (m) => {
        m.resourceId += "x";
      },
      (m) => {
        m.providerId += "x";
      },
      (m) => {
        const c = m.components[int(r, 0, 2)]!;
        c.quote.amount = (BigInt(c.quote.amount) + 1n).toString();
      },
      (m) => {
        m.components[int(r, 0, 2)]!.quote.holdSec += 1;
      },
      (m) => {
        m.components[int(r, 0, 2)]!.quote.payTo = ADDR("Z");
      },
      (m) => {
        m.components[int(r, 0, 2)]!.role += "x";
      },
      (m) => {
        m.components[int(r, 0, 2)]!.resourceId += "x";
      },
      (m) => {
        m.components[int(r, 0, 2)]!.declared.depth += 1;
      },
    ];
    for (let i = 0; i < 200; i++) {
      const m = structuredClone(base);
      mutations[int(r, 0, mutations.length - 1)]!(m);
      assert.notEqual(manifestId(m), id0);
    }
  });
  test("(extra 2) manifest cannot change after a customer reserved: altered manifest rejected by binding", () => {
    const m = manifest();
    const reserved = heldRental();
    const bound = { ...reserved, manifestId: manifestId(m) };
    assertManifestBinding(bound, m);
    assertManifestBinding(bound, { ...m, components: [...m.components].reverse() });
    throwsCode(() => assertManifestBinding(bound, { ...m, price: "9999" }), "MANIFEST_MISMATCH");
    const swapped = structuredClone(m);
    swapped.components[0]!.quote.payTo = ADDR("Q");
    throwsCode(() => assertManifestBinding(bound, swapped), "MANIFEST_MISMATCH");
  });
});

const BASE: Omit<Resource, "resourceId" | "pricing"> & { resaleAllowed?: boolean } = {
  resaleAllowed: true,
  type: "bundle",
  title: "t",
  exclusive: true,
  available: true,
  asset: { network: "algorand:test", asaId: "1", decimals: 6 },
  payTo: ADDR("B"),
  holdSec: 90,
  refundPolicy: "none",
  operations: ["op"],
};

describe("Self-reference and cycles", () => {
  test("self as component refused", () =>
    assert.ok(codes(manifest({ components: [{ ...leaf("x", "a"), providerId: SELF }], price: "1000" })).includes("SELF_REFERENCE")));
  test("path containing self refused", () =>
    assert.ok(
      codes(
        manifest({ components: [{ ...leaf("p1", "a"), declared: { depth: 1, compositionPath: [P("p1"), SELF] } }], price: "1000" }),
      ).includes("CYCLE"),
    ));
  test("depth 1 + 2 = 3 > MAX_DEPTH refused", () =>
    assert.ok(
      codes(
        manifest({ components: [{ ...leaf("p1", "a"), declared: { depth: 2, compositionPath: [P("p1"), P("p9")] } }], price: "1000" }),
      ).includes("DEPTH_EXCEEDED"),
    ));
  test("leaves > 16 refused", () => {
    const comps = [0, 1].map((i) => ({ ...leaf(`p${i}`, "a"), declared: { depth: 1, compositionPath: [P(`p${i}`)], leaves: 9 } }));
    assert.ok(codes(manifest({ components: comps, price: "2000" })).includes("LEAVES_EXCEEDED"));
  });
  test("documented limitation: a lying declaration passes (cooperating composites only, spec §4.2)", () => {
    // p1 really contains SELF below it but declares itself a leaf: the domain cannot know.
    const liar = { ...leaf("p1", "a"), declared: { depth: 0, compositionPath: [] } };
    assert.deepEqual(validateManifest(manifest({ components: [liar], price: "1000" }), CTX), { ok: true });
  });
  test("(extra 1) a composite is a Resource and a component of another composite, up to depth 2", () => {
    const innerM = manifest({ providerId: P("inner") });
    const inner = toCompositeResource(innerM, BASE, CTX);
    const asResource: Resource = inner; // same abstraction
    assert.ok(isCompositeResource(asResource));
    assert.equal(priceFor(asResource, 300), 3500n); // existing primitive rule works unchanged
    assert.equal(inner.depth, 1);
    assert.equal(inner.leaves, 3);
    const outerM = manifest({
      providerId: P("outer"),
      components: [componentRefFor(P("inner"), inner, "x", 300, "3500"), leaf("p9", "z")],
      price: "4500",
    });
    const NCTX = { ...CTX, nestedManifests: { [manifestId(innerM)]: innerM } as Record<string, CompositionManifest> };
    assert.deepEqual(validateManifest(outerM, NCTX), { ok: true });
    const outer = toCompositeResource(outerM, BASE, NCTX);
    NCTX.nestedManifests[manifestId(outerM)] = outerM;
    assert.equal(outer.depth, 2);
    assert.equal(outer.leaves, 4);
    assert.deepEqual(outer.compositionPath, [P("outer"), P("inner")]);
    // depth 3 refused
    const tooDeep = manifest({ providerId: P("top"), components: [componentRefFor(P("outer"), outer, "x", 300, "4500")], price: "4500" });
    assert.ok(codes(tooDeep, NCTX).includes("DEPTH_EXCEEDED"));
    throwsCode(() => toCompositeResource(tooDeep, BASE, NCTX), "INVALID_MANIFEST");
    // cycle via declared path: inner may not include outer
    const cyc = manifest({ providerId: P("inner"), components: [componentRefFor(P("outer"), outer, "x", 300, "4500")], price: "4500" });
    assert.ok(codes(cyc, NCTX).includes("CYCLE"));
  });
});

describe("Hold and time nesting (N3, N4)", () => {
  test("property: compositeTimes never exceeds any component bound minus margins", () => {
    const r = rng(7);
    for (let i = 0; i < 300; i++) {
      const n = int(r, 1, 8);
      const now = int(r, 0, 10_000);
      const comps = Array.from({ length: n }, (_, k) =>
        holding(k, { observed: { state: "HELD", holdUntil: now + int(r, -50, 500), exclusiveUntil: now + int(r, -50, 5000), at: now } }),
      );
      const t = compositeTimes(comps, now, MARGINS);
      for (const c of comps) {
        if (t.holdUntil !== null) assert.ok(t.holdUntil <= c.observed!.holdUntil! - 30 && t.holdUntil > now);
        if (t.exclusiveUntil !== null) assert.ok(t.exclusiveUntil <= c.observed!.exclusiveUntil! - 5 && t.exclusiveUntil > now);
      }
      assert.ok(isTimeNested({ components: comps, ...t }, MARGINS));
    }
  });
  test("missing component time → null", () => {
    const comps = [holding(0), holding(1, { observed: null })];
    assert.deepEqual(compositeTimes(comps, NOW, MARGINS), { holdUntil: null, exclusiveUntil: null });
    assert.equal(compositeTimes([], NOW, MARGINS).holdUntil, null);
  });
  test("(extra 7) time bounds valid at two levels with safety margins", () => {
    // level 1: inner composite nests within its leaves
    const leaves = [0, 1].map((k) =>
      holding(k, { observed: { state: "ACTIVE", holdUntil: 1200, exclusiveUntil: 2000 + k * 100, at: NOW } }),
    );
    const inner = compositeTimes(leaves, NOW, MARGINS);
    assert.deepEqual(inner, { holdUntil: 1170, exclusiveUntil: 1995 });
    assert.ok(isTimeNested({ components: leaves, ...inner }, MARGINS));
    // level 2: outer composite nests within the inner composite (observed as a component) and a leaf
    const outerComps = [
      holding(9, { observed: { state: "ACTIVE", holdUntil: inner.holdUntil, exclusiveUntil: inner.exclusiveUntil, at: NOW } }),
      holding(8, { observed: { state: "ACTIVE", holdUntil: 1500, exclusiveUntil: 3000, at: NOW } }),
    ];
    const outer = compositeTimes(outerComps, NOW, MARGINS);
    assert.deepEqual(outer, { holdUntil: 1140, exclusiveUntil: 1990 });
    assert.ok(isTimeNested({ components: outerComps, ...outer }, MARGINS));
    // transitively within every leaf with both levels' margins
    for (const l of leaves) assert.ok(outer.exclusiveUntil! <= l.observed!.exclusiveUntil! - 2 * MARGINS.skewSec);
    // a window that only meets the bound without the margin is refused
    assert.equal(isTimeNested({ components: outerComps, holdUntil: 1141, exclusiveUntil: 1990 }, MARGINS), false);
    assert.equal(isTimeNested({ components: outerComps, holdUntil: 1140, exclusiveUntil: 1991 }, MARGINS), false);
  });
});

describe("State machine", () => {
  test("[*] → HELD with nested hold; any refusal → REFUSED with releases, no refund", () => {
    const r = heldRental();
    assert.equal(r.state, "HELD");
    assert.equal(r.holdUntil, NOW + 90 - 30);
    const refused = openComposite(
      { rentalId: "R", manifestId: "m", price: "1", components: [holding(0), holding(1)] },
      { refusedKeys: ["k1"] },
      NOW,
      MARGINS,
    );
    assert.equal(refused.state, "REFUSED");
    assert.deepEqual(
      refused.obligations.map((o) => o.id),
      ["release_component:k0"],
    );
    const unverified = openComposite(
      { rentalId: "R", manifestId: "m", price: "1", components: [holding(0, { observed: null })] },
      { refusedKeys: [] },
      NOW,
      MARGINS,
    );
    assert.equal(unverified.state, "REFUSED");
  });
  test("every defined transition", () => {
    const held = heldRental();
    assert.equal(transition(held, { type: "HOLD_LAPSED" }, NOW).state, "EXPIRED");
    const settling = transition(held, { type: "CUSTOMER_PAYMENT_VERIFIED", txId: "T", preflightPassed: true, holdsValid: true }, NOW);
    assert.equal(settling.state, "SETTLING");
    throwsCode(
      () => transition(held, { type: "CUSTOMER_PAYMENT_VERIFIED", txId: "T", preflightPassed: false, holdsValid: true }, NOW),
      "PREFLIGHT_FAILED",
    );
    throwsCode(
      () => transition(held, { type: "CUSTOMER_PAYMENT_VERIFIED", txId: "T", preflightPassed: true, holdsValid: true }, held.holdUntil!),
      "HOLDS_NOT_VALID",
    );
    assert.equal(transition(settling, { type: "SETTLE_FAILED" }, NOW).state, "HELD");
    const unknown = transition(settling, { type: "SETTLE_UNKNOWN" }, NOW);
    assert.equal(unknown.state, "UNKNOWN");
    assert.equal(transition(settling, { type: "CUSTOMER_PAYMENT_CONFIRMED", holdsValid: true }, NOW).state, "ACQUIRING");
    assert.equal(transition(settling, { type: "CUSTOMER_PAYMENT_CONFIRMED", holdsValid: false }, NOW).state, "REFUND_DUE");
    assert.equal(transition(unknown, { type: "CUSTOMER_PAYMENT_CONFIRMED", holdsValid: true }, NOW).state, "ACQUIRING");
    assert.equal(transition(unknown, { type: "CUSTOMER_PAYMENT_CONFIRMED", holdsValid: false }, NOW).state, "REFUND_DUE");
    assert.equal(transition(unknown, { type: "CUSTOMER_PAYMENT_ABSENT" }, NOW).state, "EXPIRED");
    const act = active();
    assert.equal(act.state, "ACTIVE");
    assert.equal(act.exclusiveUntil, NOW + 10 + 300);
    assert.equal(transition(acquiring(), { type: "COMPONENT_FAILED", key: "k0" }, NOW).state, "REFUND_DUE");
    const deg = transition(act, { type: "COMPONENT_NOT_ACTIVE", key: "k1" }, NOW + 11);
    assert.equal(deg.state, "DEGRADED");
    assert.equal(transition(act, { type: "RELEASED" }, NOW).state, "ENDED");
    assert.equal(transition(act, { type: "EXPIRED" }, NOW).state, "ENDED");
    assert.equal(transition(deg, { type: "RELEASED" }, NOW).state, "ENDED");
    assert.equal(transition(deg, { type: "EXPIRED" }, NOW).state, "ENDED");
    const due = transition(deg, { type: "REFUND_OWED" }, NOW);
    assert.equal(due.state, "REFUND_DUE");
    const pending = transition(due, { type: "REFUND_SUBMITTED", txId: "RTX" }, NOW);
    assert.equal(pending.state, "REFUND_PENDING");
    const back = transition(pending, { type: "REFUND_ABSENT", ownerApproved: true, cannotSettleEvidence: "lastValid passed" }, NOW);
    assert.equal(back.state, "REFUND_DUE");
    assert.equal(back.refundTxId, null);
    throwsCode(
      () => transition(pending, { type: "REFUND_ABSENT", ownerApproved: false, cannotSettleEvidence: "x" }, NOW),
      "OWNER_APPROVAL_REQUIRED",
    );
    assert.equal(transition(pending, { type: "REFUND_CONFIRMED", txId: "RTX" }, NOW).state, "REFUNDED");
  });
  test("undefined pairs throw INVALID_TRANSITION; terminal states absorb", () => {
    for (const s of TERMINAL_COMPOSITE_STATES) {
      for (const t of COMPOSITE_EVENT_TYPES) {
        throwsCode(() => transition({ ...heldRental(), state: s }, { type: t } as CompositeEvent, NOW), "INVALID_TRANSITION");
      }
    }
    throwsCode(() => transition(heldRental(), { type: "RELEASED" }, NOW), "INVALID_TRANSITION");
    throwsCode(() => transition(heldRental(), { type: "REFUND_CONFIRMED", txId: "x" }, NOW), "INVALID_TRANSITION");
  });
  test("REFUNDED only through a confirmed refund txid matching the submitted one (F6)", () => {
    const due = transition(acquiring(), { type: "COMPONENT_FAILED", key: "k0" }, NOW);
    const pending = transition(due, { type: "REFUND_SUBMITTED", txId: "RTX" }, NOW);
    throwsCode(() => transition(pending, { type: "REFUND_CONFIRMED", txId: "OTHER" }, NOW), "REFUND_TXID_MISMATCH");
    for (const s of COMPOSITE_STATES.filter((x) => x !== "REFUND_PENDING")) {
      assert.throws(() => transition({ ...pending, state: s }, { type: "REFUND_CONFIRMED", txId: "RTX" }, NOW));
    }
  });
  test("property: random event sequences never reach ACTIVE without isBacked", () => {
    const r = rng(1234);
    const mk = (rand: () => number): CompositeEvent => {
      const t = COMPOSITE_EVENT_TYPES[int(rand, 0, COMPOSITE_EVENT_TYPES.length - 1)]!;
      const b = rand() < 0.5;
      switch (t) {
        case "CUSTOMER_PAYMENT_VERIFIED":
          return { type: t, txId: "TX", preflightPassed: b, holdsValid: rand() < 0.8 };
        case "CUSTOMER_PAYMENT_CONFIRMED":
          return { type: t, holdsValid: b };
        case "BACKING_OBSERVED":
          return { type: t, obsWindow: OBS, margins: MARGINS, durationSec: 300 };
        case "COMPONENT_FAILED":
        case "COMPONENT_NOT_ACTIVE":
          return { type: t, key: `k${int(rand, 0, 2)}` };
        case "REFUND_SUBMITTED":
        case "REFUND_CONFIRMED":
          return { type: t, txId: "RTX" };
        case "REFUND_ABSENT":
          return { type: t, ownerApproved: b, cannotSettleEvidence: rand() < 0.5 ? "ev" : "" };
        default:
          return { type: t } as CompositeEvent;
      }
    };
    const states: ComponentHolding["observed"][] = [
      null,
      { state: "UNOBSERVABLE", holdUntil: null, exclusiveUntil: null, at: 0 },
      { state: "UNKNOWN", holdUntil: null, exclusiveUntil: null, at: 0 },
      { state: "SETTLING", holdUntil: null, exclusiveUntil: null, at: 0 },
      { state: "ACTIVE", holdUntil: null, exclusiveUntil: 0, at: 0 },
    ];
    let reachedActive = 0;
    for (let run = 0; run < 2000; run++) {
      let rent = heldRental();
      let now = NOW;
      for (let step = 0; step < 25; step++) {
        now += int(r, 0, 8);
        // randomly perturb component evidence
        rent = {
          ...rent,
          components: rent.components.map((c) => {
            if (r() > 0.3) return c;
            const o = states[int(r, 0, states.length - 1)];
            const observed =
              o === null || o === undefined
                ? null
                : { ...o, at: now - int(r, 0, 30), exclusiveUntil: o.state === "ACTIVE" ? now + int(r, -10, 400) : null };
            const pay: ComponentHolding["paymentStatus"][] = ["none", "settling", "unknown", "confirmed", "failed"];
            return { ...c, observed, paymentStatus: pay[int(r, 0, 4)]! };
          }),
        };
        // sometimes make every component genuinely backed, so ACTIVE is reachable
        if (r() < 0.15) rent = activeComponents(rent, now - int(r, 0, 5));
        const before = rent;
        try {
          rent = transition(rent, mk(r), now);
        } catch {
          continue;
        }
        if (rent.state === "ACTIVE" && before.state !== "ACTIVE") {
          reachedActive++;
          assert.ok(isBacked(before, now, OBS), "ACTIVE reached without backing");
          assert.ok(isTimeNested({ ...rent, holdUntil: null }, MARGINS)); // N4 after activation
        }
        if (rent.state === "REFUNDED") assert.equal(before.state, "REFUND_PENDING");
      }
    }
    assert.ok(reachedActive > 0, "generator should reach ACTIVE at least once");
  });
  test("(extra 3) composite never ACTIVE / access-valid without verified backing of every component", () => {
    const acq = acquiring();
    // two of three components backed, third only HELD
    const partial = activeComponents(acq, NOW + 10);
    partial.components[2] = {
      ...partial.components[2]!,
      observed: { state: "HELD", holdUntil: NOW + 90, exclusiveUntil: null, at: NOW + 10 },
    };
    throwsCode(
      () => transition(partial, { type: "BACKING_OBSERVED", obsWindow: OBS, margins: MARGINS, durationSec: 300 }, NOW + 10),
      "NOT_BACKED",
    );
    // all ACTIVE but one payment not confirmed
    const unpaid = activeComponents(acq, NOW + 10);
    unpaid.components[0] = { ...unpaid.components[0]!, paymentStatus: "settling" };
    throwsCode(
      () => transition(unpaid, { type: "BACKING_OBSERVED", obsWindow: OBS, margins: MARGINS, durationSec: 300 }, NOW + 10),
      "NOT_BACKED",
    );
    // forged ACTIVE state without backing still gives no access
    const forged: CompositeRental = { ...acq, state: "ACTIVE", exclusiveUntil: NOW + 100 };
    assert.deepEqual(isCompositeAccessValid(forged, NOW + 10, OBS), { ok: false, reason: "not_backed" });
    // fully backed → access valid
    assert.deepEqual(isCompositeAccessValid(active(), NOW + 12, OBS), { ok: true });
    // backing goes stale → access refused
    assert.deepEqual(isCompositeAccessValid(active(), NOW + 10 + OBS + 1, OBS), { ok: false, reason: "not_backed" });
  });
  test("(extra 6) unknown component state is never treated as activation", () => {
    for (const st of ["UNKNOWN", "SETTLING", "UNOBSERVABLE", "HELD"] as const) {
      const r = activeComponents(acquiring(), NOW + 10);
      r.components[1] = { ...r.components[1]!, observed: { state: st, holdUntil: null, exclusiveUntil: NOW + 300, at: NOW + 10 } };
      assert.equal(isBacked(r, NOW + 10, OBS), false, st);
      throwsCode(
        () => transition(r, { type: "BACKING_OBSERVED", obsWindow: OBS, margins: MARGINS, durationSec: 300 }, NOW + 10),
        "NOT_BACKED",
      );
    }
    for (const ps of ["unknown", "settling", "none", "failed"] as const) {
      const r = activeComponents(acquiring(), NOW + 10);
      r.components[1] = { ...r.components[1]!, paymentStatus: ps };
      assert.equal(isBacked(r, NOW + 10, OBS), false, ps);
    }
    // customer payment UNKNOWN cannot jump to ACTIVE
    const unk: CompositeRental = activeComponents({ ...heldRental(), state: "UNKNOWN", customerPaymentTxId: "TX" }, NOW + 10);
    throwsCode(
      () => transition(unk, { type: "BACKING_OBSERVED", obsWindow: OBS, margins: MARGINS, durationSec: 300 }, NOW + 10),
      "INVALID_TRANSITION",
    );
    assert.deepEqual(projectState("UNKNOWN"), { state: "UNKNOWN" });
  });
  test("customer projection to the standard Rental view", () => {
    assert.deepEqual(projectState("ACQUIRING"), { state: "SETTLING" });
    assert.deepEqual(projectState("DEGRADED"), { state: "ACTIVE" });
    assert.deepEqual(projectState("REFUSED"), { error: "COMPONENT_UNAVAILABLE" });
    assert.deepEqual(projectState("REFUND_PENDING"), { error: "REFUND_OWED" });
    const meta = { agentRef: "a", payer: "p", durationSec: 300, createdAt: 0, activatedAt: null, endedAt: null, endReason: null };
    assert.equal(toRentalView(acquiring(), "bundle-1", meta)?.state, "SETTLING");
    assert.equal(toRentalView({ ...acquiring(), state: "REFUND_DUE" }, "bundle-1", meta), null);
  });
});

describe("Price coverage and precision (M2)", () => {
  const two = (a: string, b: string, price: string) => manifest({ components: [leaf("p1", "a", a), leaf("p2", "b", b)], price });
  test("Σ at the u64 boundary", () => {
    const half = (U64_MAX / 2n).toString();
    const rest = (U64_MAX - U64_MAX / 2n).toString();
    assert.deepEqual(codes(two(half, rest, U64_MAX.toString())), []);
    assert.ok(codes(two(half, rest, (U64_MAX + 1n).toString())).includes("INVALID_AMOUNT"));
    // Σ exceeds u64 → price (≤ u64) cannot cover
    assert.deepEqual(codes(two(U64_MAX.toString(), "1", U64_MAX.toString())), ["PRICE_BELOW_COST"]);
  });
  test("2^53+1 amounts are exact", () => {
    const x = (2n ** 53n + 1n).toString();
    assert.deepEqual(codes(two(x, x, (2n * (2n ** 53n + 1n)).toString())), []);
    assert.deepEqual(codes(two(x, x, (2n * (2n ** 53n + 1n) - 1n).toString())), ["PRICE_BELOW_COST"]);
  });
  test("price = Σ allowed, Σ−1 refused, Σ+1 allowed (margin)", () => {
    assert.deepEqual(codes(manifest({ price: "3000" })), []);
    assert.deepEqual(codes(manifest({ price: "2999" })), ["PRICE_BELOW_COST"]);
    assert.deepEqual(codes(manifest({ price: "3001" })), []);
  });
  test("non-canonical amounts refused", () => {
    for (const a of ["-1", "1.0", "1e3", " 1", "0x10", ""]) assert.ok(codes(manifest({ price: a })).includes("INVALID_AMOUNT"), a);
  });
});

describe("Component failure", () => {
  test("after payment: full refund + releases for the remaining components", () => {
    const ob = obligationsOnComponentFailure(acquiring(), "k1");
    assert.deepEqual(
      ob.map((o) => o.id),
      ["refund_customer:R1", "release_component:k0", "release_component:k2"],
    );
    assert.equal(ob[0]!.amount, "3500");
    assert.equal(ob[0]!.target, "TX1");
  });
  test("before payment: releases only, no refund", () => {
    const ob = obligationsOnComponentFailure(heldRental(), "k1");
    assert.deepEqual(
      ob.map((o) => o.kind),
      ["release_component", "release_component"],
    );
  });
  test("(extra 4) an unavailable component fails access closed", () => {
    const act = active();
    const t = NOW + 12;
    const gone = {
      ...act,
      components: act.components.map((c, i) =>
        i === 2 ? { ...c, observed: { state: "ENDED" as const, holdUntil: null, exclusiveUntil: null, at: t } } : c,
      ),
    };
    assert.equal(routeDecision(gone, "k2", t, OBS), "COMPONENT_NOT_ACTIVE");
    assert.deepEqual(isCompositeAccessValid(gone, t, OBS), { ok: false, reason: "not_backed" });
    const deg = transition(gone, { type: "COMPONENT_NOT_ACTIVE", key: "k2" }, t);
    assert.equal(routeDecision(deg, "k0", t, OBS), "RENTAL_NOT_ACTIVE");
    assert.equal(isCompositeAccessValid(deg, t, OBS).ok, false);
  });
});

describe("Obligations (K1, K2)", () => {
  test("obligations are created by the transition itself, before any action is attempted", () => {
    const ended = transition(active(), { type: "RELEASED" }, NOW + 20);
    assert.deepEqual(
      openObligations(ended.obligations).map((o) => o.id),
      ["release_component:k0", "release_component:k1", "release_component:k2"],
    );
    const expired = transition(heldRental(), { type: "HOLD_LAPSED" }, NOW + 100);
    assert.equal(openObligations(expired.obligations).length, 3);
    assert.equal(obligationsOnRefusal(heldRental(), ["k0"]).length, 2);
  });
  test("idempotent re-creation produces no duplicates", () => {
    const r = active();
    const once = mergeObligations([], obligationsOnRelease(r));
    const twice = mergeObligations(once, obligationsOnRelease(r));
    assert.deepEqual(twice, once);
    const f = obligationsOnComponentFailure(r, "k0");
    assert.equal(mergeObligations(mergeObligations([], f), f).length, f.length);
  });
  test("(extra 5) release and refund obligations survive incomplete compensation", () => {
    let r = transition(acquiring(), { type: "COMPONENT_FAILED", key: "k0" }, NOW);
    // one release verified, one attempt in flight, refund not yet sent
    r = { ...r, obligations: advanceObligation(r.obligations, "release_component:k1", "done", "release-evidence-1") };
    r = { ...r, obligations: advanceObligation(r.obligations, "release_component:k2", "pending", null) };
    // a retry/recovery re-derives the obligations: nothing reset, nothing duplicated, nothing lost
    r = { ...r, obligations: mergeObligations(r.obligations, obligationsOnComponentFailure(r, "k0")) };
    assert.deepEqual(
      openObligations(r.obligations).map((o) => `${o.id}:${o.state}`),
      ["refund_customer:R1:open", "release_component:k2:pending"],
    );
    throwsCode(() => advanceObligation(r.obligations, "release_component:k2", "done", null), "OBLIGATION_EVIDENCE_REQUIRED");
    throwsCode(() => advanceObligation(r.obligations, "release_component:k1", "pending", null), "OBLIGATION_REGRESSION");
    // refund submitted but lost on chain: the refund obligation stays open and the liability stays owed
    r = transition(r, { type: "REFUND_SUBMITTED", txId: "RTX" }, NOW);
    assert.equal(refundLiability(r), "3500");
    r = transition(r, { type: "REFUND_ABSENT", ownerApproved: true, cannotSettleEvidence: "lastValid passed" }, NOW);
    assert.equal(r.state, "REFUND_DUE");
    assert.equal(refundLiability(r), "3500");
    assert.ok(openObligations(r.obligations).some((o) => o.kind === "refund_customer"));
    assert.ok(openObligations(r.obligations).some((o) => o.id === "release_component:k2"));
    // only a confirmed refund closes it, and then liability is 0
    r = transition(transition(r, { type: "REFUND_SUBMITTED", txId: "RTX2" }, NOW), { type: "REFUND_CONFIRMED", txId: "RTX2" }, NOW);
    assert.equal(refundLiability(r), "0");
    assert.equal(r.obligations.find((o) => o.kind === "refund_customer")?.evidence, "RTX2");
    assert.ok(
      openObligations(r.obligations).some((o) => o.id === "release_component:k2"),
      "release survives refund completion",
    );
  });
  test("refundLiability: full price when owed, 0 otherwise", () => {
    const states: CompositeState[] = [...COMPOSITE_STATES];
    for (const s of states) {
      const want = s === "REFUND_DUE" || s === "REFUND_PENDING" || s === "RECOVERY_REQUIRED" ? "3500" : "0";
      assert.equal(refundLiability({ state: s, price: "3500" }), want, s);
    }
  });
});

describe("Acquisition deadline (C3-P2-2) + independent obligations (C3-F2)", () => {
  test("deadline with unknown component outcome → REFUND_DUE at once; releases stay open per component; never ACTIVE", () => {
    const r = transition(acquiring(), { type: "ACQUISITION_DEADLINE", unresolved: true }, NOW);
    assert.equal(r.state, "REFUND_DUE");
    assert.ok(openObligations(r.obligations).some((o) => o.kind === "refund_customer"));
    assert.equal(openObligations(r.obligations).filter((o) => o.kind === "release_component").length, r.components.length);
    assert.equal(refundLiability(r), r.price);
    assert.equal(customerRefundStatus(r), "owed");
    throwsCode(
      () => transition(r, { type: "BACKING_OBSERVED", obsWindow: OBS, margins: MARGINS, durationSec: 300 }, NOW),
      "INVALID_TRANSITION",
    );
    // The refund proceeds without any release evidence, and REFUNDED needs the matching refund txId.
    const pending = transition(r, { type: "REFUND_SUBMITTED", txId: "RTX" }, NOW);
    assert.equal(customerRefundStatus(pending), "submitted");
    throwsCode(() => transition(pending, { type: "REFUND_CONFIRMED", txId: "OTHER" }, NOW), "REFUND_TXID_MISMATCH");
    const refunded = transition(pending, { type: "REFUND_CONFIRMED", txId: "RTX" }, NOW);
    assert.equal(refunded.state, "REFUNDED");
    assert.equal(customerRefundStatus(refunded), "refunded");
    assert.ok(
      componentReleaseStatus(refunded).every((x) => x.state === "open" && x.evidence === null),
      "releases untouched by the refund",
    );
    // A release closes later, independently, and only with evidence.
    throwsCode(
      () => advanceObligation(refunded.obligations, `release_component:${r.components[0].key}`, "done", null),
      "OBLIGATION_EVIDENCE_REQUIRED",
    );
    const rel = advanceObligation(refunded.obligations, `release_component:${r.components[0].key}`, "done", "released:1");
    assert.equal(componentReleaseStatus({ ...refunded, obligations: rel })[0].state, "done");
  });
  test("customerRefundStatus never reports refunded without the matching refund evidence", () => {
    const r = transition(acquiring(), { type: "ACQUISITION_DEADLINE", unresolved: false }, NOW);
    assert.equal(customerRefundStatus({ ...r, state: "REFUNDED" }), "none", "REFUNDED state without evidence is not reported refunded");
  });
  test("legacy RECOVERY_REQUIRED record → REFUND_DUE without waiting for releases; obligations kept", () => {
    const legacy = {
      ...transition(acquiring(), { type: "ACQUISITION_DEADLINE", unresolved: true }, NOW),
      state: "RECOVERY_REQUIRED" as const,
    };
    assert.deepEqual(projectState("RECOVERY_REQUIRED"), { error: "REFUND_OWED" });
    throwsCode(() => transition(legacy, { type: "REFUND_SUBMITTED", txId: "RTX" }, NOW), "INVALID_TRANSITION");
    const due = transition(legacy, { type: "RECOVERY_RESOLVED" }, NOW);
    assert.equal(due.state, "REFUND_DUE");
    assert.equal(due.obligations.length, legacy.obligations.length, "no obligation disappears");
    assert.equal(openObligations(due.obligations).filter((o) => o.kind === "release_component").length, legacy.components.length);
  });
  test("deadline with every outcome known → REFUND_DUE directly", () => {
    const r = transition(acquiring(), { type: "ACQUISITION_DEADLINE", unresolved: false }, NOW);
    assert.equal(r.state, "REFUND_DUE");
    assert.ok(openObligations(r.obligations).some((o) => o.kind === "refund_customer"));
  });
  test("ACQUISITION_DEADLINE outside ACQUIRING is invalid", () => {
    throwsCode(() => transition(heldRental(), { type: "ACQUISITION_DEADLINE", unresolved: true }, NOW), "INVALID_TRANSITION");
    throwsCode(() => transition(active(), { type: "ACQUISITION_DEADLINE", unresolved: false }, NOW), "INVALID_TRANSITION");
  });
});

describe("Routing (O1)", () => {
  const t = NOW + 12;
  test("fresh ACTIVE component allowed", () => assert.equal(routeDecision(active(), "k0", t, OBS), "allow"));
  test("stale observation refused", () => assert.equal(routeDecision(active(), "k0", NOW + 10 + OBS + 1, OBS), "COMPONENT_UNVERIFIED"));
  test("UNOBSERVABLE → COMPONENT_UNVERIFIED", () => {
    const a = active();
    a.components[0] = { ...a.components[0]!, observed: { state: "UNOBSERVABLE", holdUntil: null, exclusiveUntil: null, at: t } };
    assert.equal(routeDecision(a, "k0", t, OBS), "COMPONENT_UNVERIFIED");
  });
  test("non-active component → COMPONENT_NOT_ACTIVE", () => {
    const a = active();
    a.components[0] = { ...a.components[0]!, observed: { state: "EXPIRED", holdUntil: null, exclusiveUntil: null, at: t } };
    assert.equal(routeDecision(a, "k0", t, OBS), "COMPONENT_NOT_ACTIVE");
  });
  test("unknown component key or composite not active fails closed", () => {
    assert.equal(routeDecision(active(), "nope", t, OBS), "COMPONENT_UNVERIFIED");
    assert.equal(routeDecision(acquiring(), "k0", t, OBS), "RENTAL_NOT_ACTIVE");
    const a = active();
    assert.equal(routeDecision(a, "k0", a.exclusiveUntil!, OBS), "RENTAL_NOT_ACTIVE");
  });
});

describe("Gate C1 review (items a–e)", () => {
  const innerM = manifest({ providerId: P("inner"), resourceId: "inner-1" });
  const NCTX = { ...CTX, nestedManifests: { [manifestId(innerM)]: innerM } };
  const innerRef = (): ComponentRef => ({
    ...leaf("inner", "inner-1", "3500"),
    declared: { depth: 1, compositionPath: [P("inner")], leaves: 3, manifestId: manifestId(innerM) },
  });
  const outer = (c: ComponentRef) => manifest({ providerId: P("outer"), components: [c], price: "3500" });

  test("(a) truthful nested declaration verified against its manifest passes", () =>
    assert.deepEqual(validateManifest(outer(innerRef()), NCTX), { ok: true }));
  test("(a) understated depth or leaves is refused and limits use the verified values", () => {
    const under = innerRef();
    under.declared = { ...under.declared, depth: 0 };
    assert.ok(codes(outer(under), NCTX).includes("NESTED_DECLARATION_MISMATCH"));
    const fewer = innerRef();
    fewer.declared = { ...fewer.declared, leaves: 1 };
    const twoComps = manifest({ providerId: P("outer"), components: [fewer, leaf("p9", "z")], price: "4500" });
    const c = codes(twoComps, { ...NCTX, limits: { maxDepth: 2, maxComponents: 8, maxLeaves: 3 } });
    assert.ok(c.includes("NESTED_DECLARATION_MISMATCH") && c.includes("LEAVES_EXCEEDED"), c.join());
    const hidPath = innerRef();
    hidPath.declared = { ...hidPath.declared, compositionPath: [] };
    assert.ok(codes(outer(hidPath), NCTX).includes("NESTED_DECLARATION_MISMATCH"));
  });
  test("(a) a composite claim without a verified manifest is refused", () => {
    assert.ok(codes(outer(innerRef()), CTX).includes("NESTED_UNVERIFIED"));
    const wrongId = innerRef();
    wrongId.declared = { ...wrongId.declared, manifestId: "0".repeat(64) };
    assert.ok(codes(outer(wrongId), NCTX).includes("NESTED_UNVERIFIED"));
    // manifest belonging to another provider/resource cannot be borrowed
    const borrowed = { ...innerRef(), resourceId: "other" };
    assert.ok(codes(outer(borrowed), NCTX).includes("NESTED_UNVERIFIED"));
    // an invalid nested manifest is not a verification
    const badInner = { ...innerM, price: "1" };
    const badRef = { ...innerRef(), declared: { ...innerRef().declared, manifestId: manifestId(badInner) } };
    assert.ok(codes(outer(badRef), { ...CTX, nestedManifests: { [manifestId(badInner)]: badInner } }).includes("NESTED_UNVERIFIED"));
  });
  test("(b) non-canonical provider ids are refused; canonical ids dedupe across URL spellings", () => {
    const raw = { ...leaf("p1", "a"), providerId: `HTTPS://P1.Example/#${ADDR("A")}` };
    assert.ok(codes(manifest({ components: [raw], price: "1000" })).includes("NON_CANONICAL_PROVIDER"));
    assert.ok(codes({ ...manifest(), providerId: "no-hash" }).includes("NON_CANONICAL_PROVIDER"));
    const a = { ...leaf("x", "r"), providerId: providerIdOf("HTTPS://Host.Example:443/", ADDR("A")) };
    const b = { ...leaf("x", "r"), providerId: providerIdOf("https://host.example", ADDR("A")) };
    assert.equal(componentKey(a), componentKey(b));
    assert.ok(codes(manifest({ components: [a, b], price: "2000" })).includes("DUPLICATE_COMPONENT"));
    // canonical order and identity are keyed by componentKey, independent of role
    const m1 = manifest();
    const m2 = { ...m1, components: m1.components.map((c) => ({ ...c })).reverse() };
    assert.deepEqual(canonicalManifest(m2).components.map(componentKey), canonicalManifest(m1).components.map(componentKey));
  });
  test("(c) resale/composition requires an explicit provider permission (default false)", () => {
    const noFlag = leaf("p1", "a");
    delete noFlag.quote.resaleAllowed;
    assert.deepEqual(codes(manifest({ components: [noFlag], price: "1000" })), ["RESALE_NOT_PERMITTED"]);
    const denied = { ...leaf("p1", "a"), quote: { ...leaf("p1", "a").quote, resaleAllowed: false } };
    assert.deepEqual(codes(manifest({ components: [denied], price: "1000" })), ["RESALE_NOT_PERMITTED"]);
    const { resaleAllowed: _, ...plain } = BASE;
    const ref = componentRefFor(P("p1"), { ...plain, resourceId: "a", pricing: [{ durationSec: 300, amount: "1" }] }, "r", 300, "1000");
    assert.equal(ref.quote.resaleAllowed, false);
    assert.ok(codes(manifest({ components: [ref], price: "1000" })).includes("RESALE_NOT_PERMITTED"));
  });
  test("(d) quoted duration must fit within verified backing minus margins", () => {
    assert.deepEqual(codes(manifest(), { ...CTX, skewSec: 0 }), []);
    assert.deepEqual(codes(manifest(), { ...CTX, skewSec: 5 }), ["DURATION_NOT_COVERED", "DURATION_NOT_COVERED", "DURATION_NOT_COVERED"]);
    const acq = acquiring();
    const at = NOW + 10;
    // backing exclusive until at+304 → nested at+299 < at+300: refused
    throwsCode(
      () =>
        transition(
          activeComponents(acq, at, at + 304),
          { type: "BACKING_OBSERVED", obsWindow: OBS, margins: MARGINS, durationSec: 300 },
          at,
        ),
      "DURATION_NOT_BACKED",
    );
    const ok = transition(
      activeComponents(acq, at, at + 305),
      { type: "BACKING_OBSERVED", obsWindow: OBS, margins: MARGINS, durationSec: 300 },
      at,
    );
    assert.equal(ok.exclusiveUntil, at + 300);
    assert.ok(isTimeNested({ ...ok, holdUntil: null }, MARGINS));
  });
  test("(d) property: ACTIVE window never exceeds any component's backing minus skew", () => {
    const r = rng(99);
    for (let i = 0; i < 300; i++) {
      const at = NOW + 10;
      const dur = int(r, 1, 600);
      const comp = activeComponents(acquiring(), at, at + int(r, 1, 700));
      comp.components = comp.components.map((c) => ({ ...c, observed: { ...c.observed!, exclusiveUntil: at + int(r, 1, 700) } }));
      try {
        const a = transition(comp, { type: "BACKING_OBSERVED", obsWindow: OBS, margins: MARGINS, durationSec: dur }, at);
        assert.equal(a.exclusiveUntil, at + dur);
        for (const c of comp.components) assert.ok(a.exclusiveUntil! <= c.observed!.exclusiveUntil! - MARGINS.skewSec);
      } catch (e) {
        assert.ok(e instanceof DomainError);
      }
    }
  });
  test("(e) property: no unresolved obligation ever disappears or regresses across any transition", () => {
    const rank = { open: 0, pending: 1, done: 2 } as const;
    const r = rng(2024);
    const types = COMPOSITE_EVENT_TYPES;
    let checked = 0;
    for (let run = 0; run < 400; run++) {
      // start from every reachable state, seeded with arbitrary obligations in every progress state
      let rent: CompositeRental = { ...active(), state: COMPOSITE_STATES[int(r, 0, COMPOSITE_STATES.length - 1)]! };
      if (rent.state === "REFUND_PENDING") rent.refundTxId = "RTX";
      rent.obligations = [...obligationsOnComponentFailure(rent, "k0"), ...obligationsOnRelease(rent)]
        .filter((o, i, a) => a.findIndex((x) => x.id === o.id) === i)
        .map((o) => {
          const st = (["open", "pending", "done"] as const)[int(r, 0, 2)]!;
          return { ...o, state: st, evidence: st === "done" ? "ev" : null };
        });
      for (let step = 0; step < 20; step++) {
        const t = types[int(r, 0, types.length - 1)]!;
        const ev = {
          type: t,
          txId: r() < 0.5 ? "RTX" : "TX9",
          key: "k1",
          preflightPassed: true,
          holdsValid: r() < 0.5,
          obsWindow: OBS,
          margins: MARGINS,
          durationSec: 300,
          ownerApproved: r() < 0.7,
          cannotSettleEvidence: r() < 0.7 ? "ev" : "",
        } as unknown as CompositeEvent;
        const before = rent;
        try {
          rent = transition(rent, ev, NOW + 12);
        } catch {
          continue;
        }
        checked++;
        for (const o of before.obligations) {
          const after = rent.obligations.find((x) => x.id === o.id);
          assert.ok(after, `${o.id} disappeared on ${before.state} -${t}->`);
          assert.ok(rank[after.state] >= rank[o.state], `${o.id} regressed`);
          if (after.state === "done") assert.ok(after.evidence, "done without evidence");
        }
        if (before.state === "REFUND_PENDING" && rent.state === "REFUND_DUE") {
          assert.equal(rent.refundTxId, null);
          assert.equal(rent.supersededRefundTxIds?.at(-1)?.txId, before.refundTxId);
        }
      }
    }
    assert.ok(checked > 50, `only ${checked} transitions exercised`);
  });
  test("(e/owner) blocked refund back to REFUND_DUE requires approval + cannot-settle evidence; confirm preserves txid", () => {
    const pending = transition(
      transition(acquiring(), { type: "COMPONENT_FAILED", key: "k0" }, NOW),
      { type: "REFUND_SUBMITTED", txId: "RTX" },
      NOW,
    );
    throwsCode(
      () => transition(pending, { type: "REFUND_ABSENT", ownerApproved: true, cannotSettleEvidence: "" }, NOW),
      "CANNOT_SETTLE_EVIDENCE_REQUIRED",
    );
    const confirmed = transition(pending, { type: "REFUND_CONFIRMED", txId: "RTX" }, NOW);
    assert.equal(confirmed.refundTxId, "RTX");
    const back = transition(pending, { type: "REFUND_ABSENT", ownerApproved: true, cannotSettleEvidence: "lastValid passed" }, NOW);
    assert.deepEqual(back.supersededRefundTxIds, [{ txId: "RTX", evidence: "lastValid passed" }]);
    assert.equal(openObligations(back.obligations).filter((o) => o.kind === "refund_customer").length, 1);
  });
});

describe("Cycle check compares normalized provider identities (C4-P2-1 follow-up)", () => {
  test("loopback aliases compare equal; distinct hosts, ports and payTo do not", () => {
    const a = providerIdOf("http://127.0.0.1:9000", ADDR("A"));
    assert.equal(providerIdentityKey(a), providerIdentityKey(providerIdOf("http://localhost:9000/", ADDR("A"))));
    assert.equal(providerIdentityKey(a), providerIdentityKey(providerIdOf("http://[::1]:9000", ADDR("A"))));
    assert.equal(providerIdentityKey(SELF), providerIdentityKey(providerIdOf("https://COMPOSITE.example.", ADDR("A"))));
    assert.notEqual(providerIdentityKey(a), providerIdentityKey(providerIdOf("http://127.0.0.1:9001", ADDR("A"))));
    assert.notEqual(providerIdentityKey(a), providerIdentityKey(providerIdOf("http://127.0.0.1:9000", ADDR("B"))));
    assert.notEqual(providerIdentityKey(SELF), providerIdentityKey(P("other")));
  });
  test("a path naming self through a host alias is a CYCLE", () => {
    const self = providerIdOf("http://127.0.0.1:9000", ADDR("A"));
    const alias = providerIdOf("http://localhost:9000", ADDR("A"));
    const m = manifest({
      providerId: self,
      components: [{ ...leaf("p1", "a"), declared: { depth: 1, compositionPath: [P("p1"), alias] } }],
      price: "1000",
    });
    assert.ok(codes(m).includes("CYCLE"));
  });
  test("a component naming self through a trailing-dot alias is SELF_REFERENCE", () => {
    const alias = providerIdOf("https://composite.example.", ADDR("A"));
    assert.ok(codes(manifest({ components: [{ ...leaf("x", "a"), providerId: alias }], price: "1000" })).includes("SELF_REFERENCE"));
  });
});
