// Task 011.0 (PR #22 final review): composite refund evidence uses the MOCK vocabulary, and a
// refund without verified mock settlement evidence is never shown as completed.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { MockRefunds, type Primitive, World } from "./world.ts";

const ROLES = ["venue", "av", "livestream"] as const;
let w: World;
let prims: Record<(typeof ROLES)[number], Primitive>;
beforeEach(async () => {
  w = await new World().init();
  prims = { venue: await w.primitive("venue"), av: await w.primitive("av"), livestream: await w.primitive("livestream") };
});
afterEach(() => w.close());

const comps = () => Object.fromEntries(ROLES.map((r) => [r, { url: prims[r].url, deviceUrl: prims[r].deviceUrl }]));
const urlOf = (i: unknown) => (typeof i === "string" ? i : i instanceof URL ? i.href : (i as Request).url);
/** livestream refuses the unpaid activate → acquisition fails → the customer is owed a refund. */
const failingLivestream = (async (input: unknown, init?: RequestInit) => {
  const url = urlOf(input);
  const paid = !!(init?.headers as Record<string, string> | undefined)?.["PAYMENT-SIGNATURE"];
  if (url.startsWith(prims.livestream.url) && url.endsWith("/activate") && !paid) return new Response("x", { status: 503 });
  return fetch(input as string, init);
}) as typeof fetch;

async function refundScenario(opts: { refunds?: MockRefunds }) {
  const c = await w.composite("event-production", comps(), {
    ...(opts.refunds ? { refunds: opts.refunds } : {}),
    fetchImpl: failingLivestream,
  });
  const r = await c.rent();
  const id = r.body.rentalId as string;
  w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
  for (let i = 0; i < 3; i++) await c.p.reconciler.runOnce();
  const v = await c.view(id, r.renterKey);
  return { c, id, v, raw: JSON.stringify(v) };
}

const noChainShapes = (raw: string) => {
  assert.ok(!raw.includes("lora.algokit.io"));
  assert.ok(!/"explorerUrl"\s*:\s*"/.test(raw), "no explorer URL anywhere in the view");
  assert.ok(!/"evidenceSource"\s*:\s*"chain"/.test(raw));
  assert.ok(!/"confirmedRound"\s*:\s*\d/.test(raw), "no round anywhere in the view");
};

describe("Task 011.0: composite refund evidence (MOCK)", () => {
  test("verified mock refund → status refunded, evidenceSource mock, no explorer URL, no round", async () => {
    const refunds = new MockRefunds();
    refunds.evidence = "confirmed";
    const { v, raw } = await refundScenario({ refunds });
    assert.equal(v.mode, "MOCK");
    assert.equal(v.error, "REFUNDED");
    assert.deepEqual(v.composite.refund, {
      liability: "0",
      txId: refunds.prepared[0],
      status: "refunded",
      evidenceSource: "mock",
      confirmedRound: null,
      explorerUrl: null,
      mock: { settlementId: refunds.prepared[0], confirmation: "simulated_confirmed" },
    });
    noChainShapes(raw);
  });

  test("sent but unverified mock refund → submitted, NOT completed: evidenceSource null, simulated_pending", async () => {
    const refunds = new MockRefunds(); // verify() → "unknown"
    const { c, id, v, raw } = await refundScenario({ refunds });
    assert.equal(c.p.store.get(id)!.rec.state, "REFUND_PENDING");
    assert.notEqual(v.error, "REFUNDED");
    assert.equal(v.composite.refund.status, "submitted");
    assert.equal(v.composite.refund.evidenceSource, null);
    assert.equal(v.composite.refund.mock.confirmation, "simulated_pending");
    assert.notEqual(v.composite.refund.liability, "0", "still owed");
    noChainShapes(raw);
  });

  test("prepared but never sent (send outcome unknown) → not completed", async () => {
    const refunds = new MockRefunds();
    refunds.sendResult = "unknown";
    refunds.evidence = "unknown";
    const { v, raw } = await refundScenario({ refunds });
    assert.notEqual(v.composite.refund.status, "refunded");
    assert.equal(v.composite.refund.evidenceSource, null);
    assert.notEqual(v.composite.refund.mock.confirmation, "simulated_confirmed");
    noChainShapes(raw);
  });

  test("no refund backend (manual default) → owed, no txId, no evidence", async () => {
    const { v, raw } = await refundScenario({});
    assert.equal(v.composite.refund.status, "owed");
    assert.equal(v.composite.refund.txId, null);
    assert.equal(v.composite.refund.evidenceSource, null);
    assert.equal(v.composite.refund.mock.confirmation, "none");
    noChainShapes(raw);
  });
});
