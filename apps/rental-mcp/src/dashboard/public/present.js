// PAYG Rental Operations Console (Task 014): pure presentation logic. No DOM, no fetch, no clock.
//
// Every function here maps fields of the existing read model to display values:
//   - composition nodes: packages/rental-domain/src/read-model.ts (CompositionNode, summarize);
//   - list / payment evidence / policy: apps/rental-mcp/src/read-tools.ts (RentalReader).
// Nothing here decides that a rental is ACTIVE, that a payment settled or that a refund was paid:
// those come from the read model (rentalStatus + freshness, the journal `settlement` label, the
// refund `stage`). This module only chooses words and colours, and counts nodes the read model gave.
// Unit-tested in apps/rental-mcp/test/dashboard-present.test.ts.

/**
 * Assets whose denomination is known. Source: packages/rental-domain/src/index.ts USDC_TESTNET_ASA
 * (Algorand TestNet USDC, 6 decimals). Any other asset is shown in base units with its ASA id.
 */
export const KNOWN_ASSETS = Object.freeze({ 10458941: { symbol: "USDC", decimals: 6, network: "Algorand TestNet" } });

/** "200000" + ASA 10458941 → "0.2 USDC"; unknown asset → "200000 base units of ASA <id>". */
export function formatAmount(amount, asaId) {
  if (amount === null || amount === undefined) return "—";
  const s = String(amount);
  const a = KNOWN_ASSETS[asaId];
  if (!/^\d+$/.test(s) || !a) return `${s} base units of ASA ${asaId ?? "?"}`;
  const v = BigInt(s);
  const d = 10n ** BigInt(a.decimals);
  const frac = (v % d).toString().padStart(a.decimals, "0").replace(/0+$/, "");
  return `${v / d}${frac ? `.${frac}` : ""} ${a.symbol}`;
}

/**
 * Short label for a public provider identity (manifest providerId, e.g. "http://127.0.0.1:64510#ADDR…").
 * Display only: the full id stays available (title / detail panel).
 */
export function providerLabel(id) {
  if (!id) return "—";
  const m = /^https?:\/\/([^/#]+)\/?#([A-Z2-7]{8,})$/.exec(id);
  if (!m) return id;
  return `${m[1]} · ${m[2].slice(0, 4)}…${m[2].slice(-4)}`;
}

/** Depth-first list of nodes with their depth (root = 0). */
export function walk(root) {
  const out = [];
  const go = (n, depth) => {
    out.push({ node: n, depth });
    for (const c of n.children) go(c, depth + 1);
  };
  if (root) go(root, 0);
  return out;
}

const ENDED_STATES = new Set(["ENDED", "EXPIRED", "RELEASED", "CANCELLED"]);
const PENDING_STATES = new Set(["HELD", "SETTLING", "ACQUIRING", "ACTIVATING"]);

/**
 * The node's state exactly as the read model reports it. A node that is not LIVE never gets the
 * "ok" tone and never shows ACTIVE: rentalStatus is "UNKNOWN" for it (read-model.ts).
 * `outdated`: the dashboard's own last refresh failed, so even LIVE data is not current.
 */
export function nodeState(n, outdated = false) {
  if (n.acquisition === "NOT_ACQUIRED") return { label: "NOT ACQUIRED", tone: "neutral", hint: "declared in the manifest only" };
  if (n.freshness !== "LIVE") return { label: n.rentalStatus ?? "UNKNOWN", tone: "warn", hint: "not confirmed now" };
  const s = n.rentalStatus ?? "—";
  if (outdated) return { label: s, tone: "outdated", hint: "as of the last successful refresh" };
  if (s === "ACTIVE") return { label: s, tone: "ok", hint: null };
  if (ENDED_STATES.has(s)) return { label: s, tone: "ended", hint: null };
  if (PENDING_STATES.has(s)) return { label: s, tone: "pending", hint: null };
  return { label: s, tone: "neutral", hint: null };
}

/** LIVE / STALE / UNKNOWN as reported; LIVE becomes OUTDATED when the dashboard's refresh failed. */
export function freshnessView(n, outdated = false) {
  if (n.freshness === "LIVE") return outdated ? { label: "OUTDATED", tone: "outdated" } : { label: "LIVE", tone: "ok" };
  if (n.freshness === "STALE") return { label: "STALE", tone: "warn" };
  return { label: "UNKNOWN", tone: "warn" };
}

/** Release obligations a node holds for its children (state "none" = no release requested yet). */
export function releaseView(n) {
  const o = n.releaseObligations;
  if (!o.length) return null;
  const done = o.filter((x) => x.state === "done").length;
  const requested = o.some((x) => x.state !== "none");
  if (!requested) return { label: "not requested", tone: "neutral", done, total: o.length };
  return { label: `${done}/${o.length} released`, tone: done === o.length ? "ok" : "pending", done, total: o.length };
}

/** The release obligation the parent holds for this node (matched by role), if any. */
export function obligationFor(parent, n) {
  if (!parent || n.role === null) return null;
  return parent.releaseObligations.find((o) => o.role === n.role) ?? null;
}

// ------------------------------------------------------------------ payments
/** Journal states (apps/rental-mcp/src/payments/journal.ts PaymentState). */
export const PAYMENT_STATE = Object.freeze({
  proposed: "Proposed",
  authorized: "Authorized",
  signed: "Signed",
  submitted: "Submitted",
  confirmed: "Confirmed",
  unknown: "Unknown outcome",
  rejected: "Rejected",
});

/** The journal `settlement` label (apps/rental-mcp/src/cli/settlement-label.ts). Only "mock" is a confirmed settlement. */
export const SETTLEMENT = Object.freeze({
  mock: { label: "Settled (MOCK, simulated)", tone: "mock", detail: "Confirmed by the provider's mock ledger. Not a blockchain transaction." },
  mock_pending: { label: "Pending — not confirmed", tone: "pending", detail: "Signed by the mock signer; the outcome is still open." },
  none: { label: "Not settled", tone: "neutral", detail: "Nothing was settled (never signed, or rejected)." },
  unlabeled: { label: "Unlabeled — not verified", tone: "warn", detail: "Not a verified settlement of any kind." },
  // Task 014A (TestNet). "testnet" needs provider confirmation AND an independent indexer observation.
  testnet: {
    label: "Settled on Algorand TestNet",
    tone: "ok",
    detail: "The provider confirmed it on chain and this console found the txId on the TestNet indexer. TestNet USDC has no monetary value.",
  },
  testnet_pending: {
    label: "Pending — not verified on TestNet",
    tone: "pending",
    detail: "Signed by the owner's TestNet keystore; not (yet) both provider-confirmed and found on the TestNet indexer.",
  },
});
export const settlementView = (label) => SETTLEMENT[label] ?? { label: String(label), tone: "warn", detail: "Unrecognised label." };

/** Provider-side evidence source (rental-server payment_events). */
export const EVIDENCE = Object.freeze({
  mock: { label: "mock settlement record", tone: "mock" },
  chain: { label: "on-chain (TestNet indexer)", tone: "ok" },
  facilitator: { label: "facilitator report only — not chain evidence", tone: "warn" },
  legacy_unlabeled: { label: "legacy, unlabeled", tone: "warn" },
});
/** Only a Lora TestNet transaction URL for a 52-char Algorand txId is ever rendered as a link. */
export const explorerLink = (url) =>
  typeof url === "string" && /^https:\/\/lora\.algokit\.io\/testnet\/transaction\/[A-Z2-7]{52}$/.test(url) ? url : null;

/** Mode-dependent wording. An unknown mode gets the MOCK wording (never overstates settlement). */
export const MODE_COPY = Object.freeze({
  MOCK: {
    banner: [
      "MOCK settlement",
      ' — payments are simulated. No blockchain transaction was made and there are no explorer links. "Settled" here means a local mock settlement, not on-chain evidence.',
    ],
    paymentsBadge: ["MOCK settlement · no blockchain", "mock"],
    legend: ["MOCK", "mock", "Simulated settlement. No blockchain transaction."],
    txNote: " mock settlement id — not on any blockchain; no explorer link",
    refundNote: "The MOCK runtime records refund obligations. It never sends a refund.",
  },
  TESTNET: {
    banner: [
      "Algorand TestNet",
      " — real TestNet transactions with TestNet USDC, which has no monetary value. Never MainNet. A payment is settled only when it is labelled “Settled on Algorand TestNet”.",
    ],
    paymentsBadge: ["Algorand TestNet · test funds only", "ok"],
    legend: ["TESTNET", "ok", "Algorand TestNet transaction; TestNet USDC has no monetary value."],
    txNote: " TestNet transaction id",
    refundNote: "Refund obligations are recorded only. No refund is ever sent, on TestNet or otherwise.",
  },
});
export const modeCopy = (mode) => MODE_COPY[mode] ?? MODE_COPY.MOCK;

export const evidenceView = (src) => (src ? (EVIDENCE[src] ?? { label: String(src), tone: "warn" }) : { label: "none", tone: "neutral" });

/**
 * Lifecycle steps of one journal record, from its own history only. A step is "done" only when the
 * history contains that state; its time is the first time it was reached. Terminal rejected / unknown
 * are reported as such, never folded into "confirmed".
 */
export function paymentSteps(p) {
  const first = (s) => p.history.find((h) => h.state === s)?.at ?? null;
  const steps = ["authorized", "signed", "submitted", "confirmed"].map((s) => ({
    key: s,
    label:
      s === "confirmed" && p.settlement === "mock"
        ? "Confirmed (MOCK)"
        : s === "confirmed" && p.settlement === "testnet"
          ? "Confirmed (TestNet)"
          : PAYMENT_STATE[s],
    at: first(s),
    done: first(s) !== null,
  }));
  const terminal =
    p.state === "rejected"
      ? { key: "rejected", label: "Rejected", at: first("rejected"), tone: "bad" }
      : p.state === "unknown"
        ? { key: "unknown", label: "Unknown outcome", at: first("unknown"), tone: "warn" }
        : null;
  return { steps, terminal, current: p.state };
}

/**
 * Refund stage from get_payment_evidence (REFUND_DUE / REFUND_PENDING / REFUNDED). REFUNDED is shown as
 * completed only when the composition's refund view says evidence is recorded; otherwise it is "reported".
 */
export function refundView(stage, refund) {
  if (!stage) return { label: "No refund on this rental", tone: "neutral", completed: false };
  if (stage === "REFUND_DUE") return { label: "Refund owed — not sent", tone: "warn", completed: false };
  if (stage === "REFUND_PENDING") return { label: "Refund submitted — not verified", tone: "pending", completed: false };
  if (stage === "REFUNDED")
    return refund?.evidenceRecorded === true
      ? { label: "Refunded (MOCK, evidence recorded)", tone: "mock", completed: true }
      : { label: "Refund reported — no evidence recorded", tone: "warn", completed: false };
  return { label: String(stage), tone: "warn", completed: false };
}

// ------------------------------------------------------------------ overview metrics
/**
 * Metrics for the overview strip. Each one names its source and its scope: "global" (every rental this
 * agent holds) or "selected" (the rental in focus). A metric whose source is unavailable is "—".
 * `list`, `comp`, `pay`: the `data` of list_rentals, get_composition, get_payment_evidence (or null).
 */
export function metrics({ list, comp, pay }) {
  const nodes = comp ? walk(comp.root).map((x) => x.node) : [];
  const m = [];
  m.push({
    key: "active",
    label: "Agent active rentals",
    value: list ? String(list.counts.active ?? 0) : "—",
    sub: list ? `of ${list.items.length} listed` : "unavailable",
    tone: "neutral",
    source: "list_rentals: rentals whose category is 'active' (all rentals of this agent)",
  });
  m.push({
    key: "nodes",
    label: "Resource nodes",
    value: comp ? String(nodes.length) : "—",
    sub: comp ? `${comp.summary.leaves} leaf resources` : "no rental selected",
    tone: "neutral",
    source: "get_composition: nodes in the selected rental's tree",
  });
  m.push({
    key: "composite",
    label: "Composite providers",
    value: comp?.summary.providers ? String(comp.summary.providers.composite) : "—",
    sub: "rent other providers",
    tone: "neutral",
    source: "get_composition summary.providers.composite (distinct providerIds)",
  });
  m.push({
    key: "independent",
    label: "Independent providers",
    value: comp?.summary.providers ? String(comp.summary.providers.primitive) : "—",
    sub: "own the resource",
    tone: "neutral",
    source: "get_composition summary.providers.primitive (distinct providerIds)",
  });
  const live = nodes.filter((n) => n.freshness === "LIVE").length;
  m.push({
    key: "availability",
    label: "Provider availability",
    value: comp ? `${live}/${nodes.length}` : "—",
    sub: !comp ? "no rental selected" : live === nodes.length ? "all answering" : `${nodes.length - live} not answering`,
    tone: !comp ? "neutral" : live === nodes.length ? "ok" : "warn",
    source: "get_composition: nodes whose freshness is LIVE",
  });
  const obl = nodes.flatMap((n) => n.releaseObligations);
  const done = obl.filter((o) => o.state === "done").length;
  const open = obl.filter((o) => o.state === "open" || o.state === "pending").length;
  const requested = obl.some((o) => o.state !== "none");
  m.push({
    key: "release",
    label: "Release obligations pending",
    value: comp ? String(open) : "—",
    sub: !comp ? "no rental selected" : !requested ? `release not requested (${obl.length})` : `${done}/${obl.length} released`,
    tone: !comp ? "neutral" : open > 0 ? "pending" : requested && done === obl.length ? "ok" : "neutral",
    source: "get_composition: releaseObligations in state open or pending",
  });
  const latest = pay?.customer.length ? [...pay.customer].sort((a, b) => b.createdAt - a.createdAt)[0] : null;
  const sv = latest ? settlementView(latest.settlement) : null;
  const rv = pay?.refund.stage ? refundView(pay.refund.stage, comp?.refund) : null;
  m.push({
    key: "payment",
    label: "Payment",
    value: !pay ? "—" : sv ? sv.label : "No payment",
    sub: rv ? rv.label : latest ? formatAmount(latest.amount, latest.asaId) : pay ? "none recorded" : "no rental selected",
    tone: rv ? rv.tone : sv ? sv.tone : "neutral",
    source: "get_payment_evidence: latest journal record's settlement label; refund stage",
  });
  return m.map((x) => ({ ...x, scope: x.key === "active" ? "global" : "selected" }));
}

/** One line of overall status for the top bar. */
export function systemStatus({ outdated, comp, list }) {
  if (outdated) return { label: "Data outdated — last refresh failed", tone: "warn" };
  if (comp && comp.root.completeness === "PARTIAL") {
    const n = walk(comp.root).filter((x) => x.node.freshness !== "LIVE").length;
    return { label: `Degraded — ${n} node${n === 1 ? "" : "s"} not confirmed`, tone: "warn" };
  }
  if (list?.items.some((x) => x.freshness !== "LIVE" && x.rentalId)) return { label: "Some rentals could not be read", tone: "warn" };
  if (!comp) return { label: list ? "No rental selected" : "Loading", tone: "neutral" };
  return { label: "All providers responding", tone: "ok" };
}

// ------------------------------------------------------------------ timeline
/** Events the runtime does not record with a timestamp; listed, never synthesized. */
export const NOT_RECORDED = Object.freeze([
  "the moment a provider became unavailable (only its last successful observation is recorded)",
  "the moment a provider recovered",
  "the moment a release was requested (only each resource's end time is recorded)",
]);

/**
 * Chronological events from recorded timestamps only (all in seconds):
 *   reservation createdAt (MCP store), journal history (MCP payment journal), provider settledAt
 *   (provider record), node activatedAt / endedAt (composition), and the last successful observation
 *   of a node that is not answering now (composition observedAt).
 * `item`: the list_rentals item for the rental (or null).
 */
export function timeline({ item, comp, pay }) {
  const ev = [];
  if (item?.createdAt) {
    const at = Math.floor(Date.parse(item.createdAt) / 1000);
    if (Number.isFinite(at))
      ev.push({ at, type: "Reservation created", subject: item.resourceId, result: item.reservation, source: "MCP reservation store", tone: "neutral" });
  }
  for (const p of pay?.customer ?? [])
    for (const h of p.history)
      ev.push({
        at: h.at,
        type: `Payment ${PAYMENT_STATE[h.state]?.toLowerCase() ?? h.state}`,
        subject: p.paymentId,
        result:
          h.state === "confirmed" ? settlementView(p.settlement).label : h.state === "rejected" ? `rejected${p.reason ? ` (${p.reason})` : ""}` : h.state,
        source: "MCP payment journal",
        tone: h.state === "rejected" ? "bad" : h.state === "unknown" ? "warn" : h.state === "confirmed" ? settlementView(p.settlement).tone : "neutral",
      });
  for (const q of pay?.provider.payments ?? [])
    if (typeof q.settledAt === "number")
      ev.push({
        at: q.settledAt,
        type: "Provider recorded settlement",
        subject: q.kind,
        result: `${q.status} · ${evidenceView(q.evidenceSource).label}`,
        source: "provider record",
        tone: evidenceView(q.evidenceSource).tone,
      });
  const all = comp ? walk(comp.root) : [];
  const parentOf = new Map();
  for (const { node } of all) for (const c of node.children) parentOf.set(c, node);
  for (const { node: n } of all) {
    const subject = n.path || `${n.resourceId} (my rental)`;
    const confirmed = n.freshness === "LIVE";
    if (typeof n.activatedAt === "number")
      ev.push({
        at: n.activatedAt,
        type: "Resource activated",
        subject,
        result: confirmed ? "activated" : "activated (node not confirmed now)",
        source: "composition (provider-reported)",
        tone: "neutral",
      });
    if (typeof n.endedAt === "number") {
      const o = obligationFor(parentOf.get(n), n);
      ev.push({
        at: n.endedAt,
        type: "Resource ended",
        subject,
        result: o?.state === "done" ? `released${o.evidenceRecorded ? " · evidence recorded" : ""}` : "ended",
        source: "composition (provider-reported)",
        tone: "ended",
      });
    }
    if (!confirmed && typeof n.observedAt === "number")
      ev.push({
        at: n.observedAt,
        type: "Last successful observation",
        subject,
        result: `${n.lastObservedStatus ?? "?"} — not answering now${n.reason ? ` (${n.reason})` : ""}`,
        source: "composition (stored observation)",
        tone: "warn",
      });
  }
  // Stable sort: equal timestamps keep the order above (reservation → payment → provider → nodes).
  return ev.map((e, i) => ({ e, i })).sort((a, b) => a.e.at - b.e.at || a.i - b.i).map((x) => x.e);
}
