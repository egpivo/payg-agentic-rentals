// Task 014: the console's presentation logic (apps/rental-mcp/src/dashboard/public/present.js).
// Fixtures are built with the read model's own helpers and validated by its schemas, so the tests
// cannot rely on a field the read model does not have. Covers D1 (metrics from authoritative data),
// D3 (UNKNOWN/STALE never ACTIVE, PARTIAL) and D4 (payment and refund honesty) without a browser.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type CompositionNode, CompositionNodeSchema, primitiveNode, RefundView, summarize } from "@payg/rental-domain";

const P: any = await import(String(new URL("../src/dashboard/public/present.js", import.meta.url)));

const T0 = 1_797_857_465;
const leaf = (path: string, role: string, providerId: string, state = "ACTIVE") =>
  primitiveNode(
    {
      resourceId: `${role}-1`,
      state,
      holdUntil: null,
      activatedAt: T0 + 2,
      exclusiveUntil: T0 + 182,
      endedAt: null,
      payments: [{ status: "confirmed" }],
    },
    { path, role, providerId, observedAt: T0 + 3 },
  );
const composite = (
  path: string,
  role: string | null,
  providerId: string,
  children: CompositionNode[],
  resourceId: string,
): CompositionNode => ({
  ...leaf(path, role ?? "x", providerId),
  role,
  resourceId,
  kind: "composite",
  manifestHash: "sha256:abc",
  compositeState: "ACTIVE",
  releaseObligations: children.map((c) => ({ role: c.role, state: "none" as const, evidenceRecorded: false })),
  children,
  completeness: children.every((c) => c.completeness === "COMPLETE") ? "COMPLETE" : "PARTIAL",
});
/** The demo topology's shape: media-campaign → event-production (venue, av, livestream) + ads. */
function tree(down?: { freshness: "STALE" | "UNKNOWN" }) {
  const live = leaf("event/livestream", "livestream", "livestream-provider");
  const ls: CompositionNode = down
    ? {
        ...live,
        freshness: down.freshness,
        rentalStatus: "UNKNOWN",
        lastObservedStatus: down.freshness === "STALE" ? "ACTIVE" : null,
        reason: "DOWNSTREAM_UNAVAILABLE",
        completeness: "PARTIAL",
      }
    : live;
  const event = composite(
    "event",
    "event",
    "event-production",
    [leaf("event/venue", "venue", "venue-provider"), leaf("event/av", "av", "av-provider"), ls],
    "event-01",
  );
  const root = composite("", null, "media-campaign", [event, leaf("ads", "ads", "ads-provider")], "campaign-01");
  return CompositionNodeSchema.parse(root);
}
const comp = (root: CompositionNode, refund: unknown = null) => ({
  schemaVersion: 1,
  rentalId: "rnt_1",
  root,
  refund,
  summary: summarize(root),
});
const payment = (state: string, settlement: string, history: string[], extra: Record<string, unknown> = {}) => ({
  paymentId: "pay_1",
  purpose: "activation",
  state,
  settlement,
  amount: "200000",
  asaId: 10458941,
  network: "algorand-testnet",
  txId: settlement === "none" ? null : "MOCKTX1",
  reason: null,
  submissionAttempts: 1,
  createdAt: T0,
  updatedAt: T0 + 1,
  history: history.map((s, i) => ({ state: s, at: T0 + i })),
  ...extra,
});
const pay = (customer: unknown[], stage: string | null = null) => ({
  schemaVersion: 1,
  rentalId: "rnt_1",
  customer,
  provider: { freshness: "LIVE", payments: [] },
  refund: { status: null, compositeState: null, stage },
  note: "MOCK",
});
const list = {
  schemaVersion: 1,
  items: [{ rentalId: "rnt_1", category: "active", freshness: "LIVE" }],
  nextCursor: null,
  counts: { active: 1 },
};
const kpi = (ms: any[], key: string) => ms.find((m) => m.key === key);

describe("Task 014 console presentation", () => {
  test("D1 metrics come from the read model: nodes, provider counts, availability, releases", () => {
    const c = comp(tree());
    const ms = P.metrics({
      list,
      comp: c,
      pay: pay([payment("confirmed", "mock", ["proposed", "authorized", "signed", "submitted", "confirmed"])]),
    });
    assert.equal(kpi(ms, "active").value, "1");
    assert.equal(kpi(ms, "nodes").value, "6");
    assert.equal(kpi(ms, "composite").value, String(c.summary.providers.composite));
    assert.equal(kpi(ms, "independent").value, String(c.summary.providers.primitive));
    assert.deepEqual([kpi(ms, "composite").value, kpi(ms, "independent").value], ["2", "4"]);
    assert.equal(kpi(ms, "availability").value, "6/6");
    assert.equal(kpi(ms, "release").value, "0");
    assert.match(kpi(ms, "release").sub, /not requested/);
    assert.equal(kpi(ms, "payment").value, "Settled (MOCK, simulated)");
    for (const m of ms) assert.ok(m.source.length > 10, `${m.key} names its source`);
    // No rental selected: per-rental metrics are "—", never zero-filled guesses.
    const none = P.metrics({ list, comp: null, pay: null });
    for (const k of ["nodes", "composite", "independent", "availability", "release", "payment"]) assert.equal(kpi(none, k).value, "—", k);
  });

  test("Scope: agent active rentals is global; every other metric describes the selected rental only", () => {
    // Three rentals of this agent: two active, one ended. The selected one is the ENDED rental.
    const multi = {
      schemaVersion: 1,
      items: [
        { rentalId: "rnt_a", category: "active", freshness: "LIVE" },
        { rentalId: "rnt_b", category: "active", freshness: "LIVE" },
        { rentalId: "rnt_c", category: "ended", freshness: "LIVE" },
      ],
      nextCursor: null,
      counts: { active: 2, ended: 1 },
    };
    const ended = tree();
    for (const { node } of P.walk(ended)) {
      node.rentalStatus = "ENDED";
      node.lastObservedStatus = "ENDED";
      node.releaseObligations = node.releaseObligations.map((o: any) => ({ ...o, state: "done", evidenceRecorded: true }));
    }
    const sel = comp(CompositionNodeSchema.parse(ended));
    assert.equal(sel.summary.activeLive, 0, "the selected rental has nothing active");
    const ms = P.metrics({ list: multi, comp: sel, pay: pay([]) });
    assert.equal(kpi(ms, "active").label, "Agent active rentals");
    assert.equal(kpi(ms, "active").scope, "global");
    assert.equal(kpi(ms, "active").value, "2", "global count comes from list_rentals, not from the selected rental");
    assert.equal(kpi(ms, "active").sub, "of 3 listed");
    for (const k of ["nodes", "composite", "independent", "availability", "release", "payment"])
      assert.equal(kpi(ms, k).scope, "selected", k);
    assert.equal(kpi(ms, "nodes").value, "6");
    assert.equal(kpi(ms, "release").value, "0");
    assert.equal(kpi(ms, "release").sub, "5/5 released");
    assert.equal(kpi(ms, "payment").value, "No payment", "the selected rental's own payments, not another rental's");
    // Same agent, different selection (an active rental with a payment): the global count does not move.
    const ms2 = P.metrics({
      list: multi,
      comp: comp(tree()),
      pay: pay([payment("confirmed", "mock", ["proposed", "authorized", "signed", "submitted", "confirmed"])]),
    });
    assert.equal(kpi(ms2, "active").value, "2");
    assert.equal(kpi(ms2, "payment").value, "Settled (MOCK, simulated)");
    assert.equal(kpi(ms2, "release").sub, "release not requested (5)");
  });

  test("Provider identities are shortened for display only", () => {
    assert.equal(P.providerLabel("http://127.0.0.1:64510#YPB4HQ6DYPB4HQ6DYPBRO3SJLU"), "127.0.0.1:64510 · YPB4…SJLU");
    assert.equal(P.providerLabel("media-campaign"), "media-campaign");
    assert.equal(P.providerLabel(null), "—");
  });

  test("D1 amounts use the verified denomination; unknown assets stay in base units", () => {
    assert.equal(P.formatAmount("200000", 10458941), "0.2 USDC");
    assert.equal(P.formatAmount("1000000", 10458941), "1 USDC");
    assert.equal(P.formatAmount("1", 10458941), "0.000001 USDC");
    assert.equal(P.formatAmount("200000", 31566704), "200000 base units of ASA 31566704");
  });

  test("D3 a provider outage is never ACTIVE: UNKNOWN/STALE, PARTIAL up the tree, availability drops", () => {
    for (const freshness of ["STALE", "UNKNOWN"] as const) {
      const root = tree({ freshness });
      const nodes = P.walk(root).map((x: any) => x.node);
      const ls = nodes.find((n: any) => n.path === "event/livestream");
      const st = P.nodeState(ls);
      assert.notEqual(st.label, "ACTIVE");
      assert.notEqual(st.tone, "ok");
      assert.equal(P.freshnessView(ls).label, freshness);
      assert.equal(nodes.find((n: any) => n.path === "event").completeness, "PARTIAL");
      assert.equal(root.completeness, "PARTIAL");
      assert.equal(nodes.find((n: any) => n.path === "ads").completeness, "COMPLETE");
      const ms = P.metrics({ list, comp: comp(root), pay: null });
      assert.equal(kpi(ms, "availability").value, "5/6");
      assert.equal(kpi(ms, "availability").tone, "warn");
      assert.match(P.systemStatus({ outdated: false, comp: comp(root), list }).label, /Degraded — 1 node not confirmed/);
    }
    // Recovery: the same tree LIVE again is COMPLETE and "all answering".
    const ms = P.metrics({ list, comp: comp(tree()), pay: null });
    assert.equal(kpi(ms, "availability").sub, "all answering");
    assert.equal(P.systemStatus({ outdated: false, comp: comp(tree()), list }).tone, "ok");
  });

  test("D3 a failed dashboard refresh marks LIVE data OUTDATED, never ok", () => {
    const n = P.walk(tree()).map((x: any) => x.node)[0];
    assert.equal(P.nodeState(n, true).tone, "outdated");
    assert.equal(P.freshnessView(n, true).label, "OUTDATED");
    assert.match(P.systemStatus({ outdated: true, comp: comp(tree()), list }).label, /outdated/i);
  });

  test("D4 payment states: authorized, signed, submitted, confirmed (MOCK), pending, unknown, rejected", () => {
    const confirmed = P.paymentSteps(payment("confirmed", "mock", ["proposed", "authorized", "signed", "submitted", "confirmed"]));
    assert.deepEqual(
      confirmed.steps.map((s: any) => [s.key, s.done]),
      [
        ["authorized", true],
        ["signed", true],
        ["submitted", true],
        ["confirmed", true],
      ],
    );
    assert.equal(confirmed.steps[3].label, "Confirmed (MOCK)");
    assert.equal(confirmed.terminal, null);

    const pending = P.paymentSteps(payment("submitted", "mock_pending", ["proposed", "authorized", "signed", "submitted"]));
    assert.equal(pending.steps[3].done, false);
    assert.equal(P.settlementView("mock_pending").label, "Pending — not confirmed");

    const authorizedOnly = P.paymentSteps(payment("authorized", "none", ["proposed", "authorized"]));
    assert.deepEqual(
      authorizedOnly.steps.map((s: any) => s.done),
      [true, false, false, false],
    );
    assert.equal(P.settlementView("none").label, "Not settled");

    const unknown = P.paymentSteps(payment("unknown", "mock_pending", ["proposed", "authorized", "signed", "submitted", "unknown"]));
    assert.equal(unknown.terminal.key, "unknown");
    assert.equal(unknown.steps[3].done, false, "unknown is never folded into confirmed");

    const rejected = P.paymentSteps(payment("rejected", "none", ["proposed", "rejected"], { reason: "POLICY_DENIED" }));
    assert.equal(rejected.terminal.key, "rejected");
    assert.deepEqual(
      rejected.steps.map((s: any) => s.done),
      [false, false, false, false],
    );

    // A confirmed record without the mock label is not shown as settled.
    const unl = P.settlementView("unlabeled");
    assert.equal(unl.label, "Unlabeled — not verified");
    assert.notEqual(unl.tone, "mock");
    assert.equal(
      P.paymentSteps(payment("confirmed", "unlabeled", ["proposed", "authorized", "signed", "submitted", "confirmed"])).steps[3].label,
      "Confirmed",
    );
    // No label ever claims a blockchain confirmation.
    for (const k of ["mock", "mock_pending", "none", "unlabeled"])
      assert.doesNotMatch(`${P.SETTLEMENT[k].label} ${P.SETTLEMENT[k].detail}`, /on-chain confirmed|confirmed on-chain|explorer/i);
  });

  test("D4 refunds: an obligation is never shown as a completed refund", () => {
    assert.equal(P.refundView(null, null).label, "No refund on this rental");
    const due = P.refundView("REFUND_DUE", RefundView.parse({ status: "owed", amount: "200000", evidenceRecorded: false }));
    assert.equal(due.label, "Refund owed — not sent");
    assert.equal(due.completed, false);
    const pend = P.refundView("REFUND_PENDING", RefundView.parse({ status: "submitted", amount: "200000", evidenceRecorded: false }));
    assert.equal(pend.label, "Refund submitted — not verified");
    assert.equal(pend.completed, false);
    // REFUNDED without recorded evidence is "reported", not completed.
    const noEv = P.refundView("REFUNDED", RefundView.parse({ status: "refunded", amount: "200000", evidenceRecorded: false }));
    assert.equal(noEv.completed, false);
    assert.match(noEv.label, /no evidence recorded/);
    const ev = P.refundView("REFUNDED", RefundView.parse({ status: "refunded", amount: "200000", evidenceRecorded: true }));
    assert.equal(ev.completed, true);
    const ms = P.metrics({
      list,
      comp: comp(tree()),
      pay: pay([payment("confirmed", "mock", ["proposed", "authorized", "signed", "submitted", "confirmed"])], "REFUND_DUE"),
    });
    assert.equal(kpi(ms, "payment").sub, "Refund owed — not sent");
  });

  test("Timeline uses recorded timestamps only, in order, and lists what is not recorded", () => {
    const root = tree({ freshness: "STALE" });
    const ev = P.timeline({
      item: { resourceId: "campaign-01", reservation: "reserved", createdAt: new Date((T0 - 5) * 1000).toISOString() },
      comp: comp(root),
      pay: pay([payment("confirmed", "mock", ["proposed", "authorized", "signed", "submitted", "confirmed"])]),
    });
    const ats = ev.map((e: any) => e.at);
    assert.deepEqual(
      ats,
      [...ats].sort((a, b) => a - b),
      "chronological",
    );
    assert.equal(ev[0].type, "Reservation created");
    assert.ok(ev.some((e: any) => e.type === "Payment signed"));
    assert.equal(ev.filter((e: any) => e.type === "Resource activated").length, 6);
    const obs = ev.filter((e: any) => e.type === "Last successful observation");
    assert.equal(obs.length, 1);
    assert.match(obs[0].result, /not answering now/);
    // No synthesized events: every event time is one of the recorded inputs.
    const recorded = new Set([T0 - 5, T0, T0 + 1, T0 + 2, T0 + 3, T0 + 4]);
    for (const e of ev) assert.ok(recorded.has(e.at), `${e.type} at ${e.at} is a recorded time`);
    assert.ok(!ev.some((e: any) => /recovered|unavailable since|release requested/i.test(e.type)));
    assert.equal(P.NOT_RECORDED.length, 3);
  });
});

describe("Task 014A: TestNet wording (present.js)", () => {
  const TX = "C6E4NKYITYWFA4L7EK5W5BC24QHSOTMD5Z6SNADXERFI7LKIWQIQ";
  test("settlement and evidence labels: only 'testnet' reads as settled on TestNet; unknown labels warn", () => {
    assert.equal(P.settlementView("testnet").label, "Settled on Algorand TestNet");
    assert.equal(P.settlementView("testnet").tone, "ok");
    assert.match(P.settlementView("testnet_pending").label, /^Pending — not verified/);
    assert.equal(P.settlementView("testnet_pending").tone, "pending");
    assert.equal(P.settlementView("onchain").tone, "warn");
    assert.equal(P.evidenceView("chain").label, "on-chain (TestNet indexer)");
    assert.match(P.evidenceView("facilitator").label, /not chain evidence/);
  });
  test("explorer links: only a Lora TestNet transaction URL for a well-formed txId", () => {
    assert.equal(P.explorerLink(`https://lora.algokit.io/testnet/transaction/${TX}`), `https://lora.algokit.io/testnet/transaction/${TX}`);
    for (const bad of [
      `https://lora.algokit.io/mainnet/transaction/${TX}`,
      `http://lora.algokit.io/testnet/transaction/${TX}`,
      `https://lora.algokit.io.evil/testnet/transaction/${TX}`,
      `https://lora.algokit.io/testnet/transaction/${TX}?x=1`,
      "https://lora.algokit.io/testnet/transaction/mock-123",
      "javascript:alert(1)",
      null,
      undefined,
    ])
      assert.equal(P.explorerLink(bad), null, String(bad));
  });
  test("mode copy: TESTNET discloses test funds and never MainNet; an unknown mode falls back to MOCK wording", () => {
    assert.match(P.modeCopy("TESTNET").banner.join(""), /TestNet USDC, which has no monetary value\. Never MainNet/);
    assert.match(P.modeCopy("TESTNET").refundNote, /No refund is ever sent/);
    assert.deepEqual(P.modeCopy("LIVE"), P.modeCopy("MOCK"));
    assert.deepEqual(P.modeCopy(null), P.MODE_COPY.MOCK);
  });
});
