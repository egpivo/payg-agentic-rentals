// Task 011 Phase 1A (Gates V1–V4): rental visibility through the REAL MCP binary (stdio, standard
// MCP client) on the real local multi-process topology (MOCK payments, 127.0.0.1 only):
//   Customer MCP → Composite A → { Composite B → venue + av + livestream, ads }
// Used by `npm run demo:visibility` (writes docs/demo/p1a-visibility-run.json) and by
// apps/e2e/test/p1a-visibility.test.ts (CI). Every tool output in the transcript is the real
// runtime output; nothing is hand-written.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { scanArtifact } from "./secret-scan.ts";
import {
  assertNoSecrets,
  type Customer,
  call,
  customerSecrets,
  type Envelope,
  facilitatorEvidence,
  journal,
  levelStates,
  signedCount,
  startCustomer,
  Transcript,
} from "./storyline.ts";
import { isAlive, startTopology, type Topology, until } from "./topology.ts";

const ro = <T>(file: string, fn: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const count = (file: string, sql: string) => ro(file, (db) => (db.prepare(sql).get() as { n: number }).n);

/**
 * Gate V4 counters: everything a payment-side effect would change. Taken before and after each
 * batch of read-only tool calls (only while nothing else is in flight).
 */
export async function sideEffectCounters(t: Topology, customers: Customer[]) {
  const providerDbs = [...t.primitives.map((p) => p.dbPath), ...t.composites.map((c) => c.dbPath)];
  const orch = t.composites.map((c) => c.orchestrationDb);
  const fac = await facilitatorEvidence(t);
  const logsDir = join(t.dir, "logs");
  const rotations = readdirSync(logsDir)
    .map((f) => readFileSync(join(logsDir, f), "utf8").split('"event":"token.rotated"').length - 1)
    .reduce((a, b) => a + b, 0);
  return {
    customerSignatures: customers.reduce((n, m) => n + signedCount(m), 0),
    customerJournal: customers.map((m) => journal(m).map((p) => `${p.paymentId}:${p.state}`)),
    rentals: providerDbs.reduce((n, f) => n + count(f, "SELECT COUNT(*) n FROM rentals"), 0),
    providerPayments: providerDbs.reduce((n, f) => n + count(f, "SELECT COUNT(*) n FROM payment_events"), 0),
    accessTokens: providerDbs.reduce((n, f) => n + count(f, "SELECT COUNT(*) n FROM access_tokens"), 0),
    releases: providerDbs.reduce((n, f) => n + count(f, "SELECT COUNT(*) n FROM releases"), 0),
    facilitatorSettlements: fac.settlements.length,
    facilitatorSettleCalls: fac.calls.settle.length,
    refundIntents: orch.reduce((n, f) => n + count(f, "SELECT COUNT(*) n FROM refund_intents"), 0),
    refundEvents: orch.reduce((n, f) => n + count(f, "SELECT COUNT(*) n FROM composite_events WHERE event LIKE '%refund%'"), 0),
    tokenRotations: rotations,
  };
}

const walk = (n: any, out: any[] = []) => {
  out.push(n);
  for (const c of n.children) walk(c, out);
  return out;
};
const byRole = (root: any, role: string) => walk(root).find((n) => n.role === role);

export async function runVisibility(opts: { baseDir?: string; label: string }) {
  const tr = new Transcript();
  const leaks: string[] = [];
  const t = await startTopology({ baseDir: opts.baseDir });
  const runDir = t.dir;
  const gates: Record<string, string> = {};
  const answers: Record<string, unknown> = {};
  const examples: Record<string, unknown> = {};
  const S = "visibility";
  const cfg = t.topo.customer;
  const victim = t.primitives.find((p) => p.providerId === t.topo.drills.componentUnavailable.providerId)!;
  const customers: Customer[] = [];
  /** A batch of read-only calls with the V4 counters around it. */
  const readOnly = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const before = await sideEffectCounters(t, customers);
    const r = await fn();
    const after = await sideEffectCounters(t, customers);
    assert.deepEqual(after, before, `${label}: read-only calls changed payment-side state`);
    tr.add(S, "v4.zero_side_effects", { batch: label, counters: after });
    return r;
  };
  try {
    const m = await startCustomer(t, "visibility", t.customerHome("visibility", t.customerTarget.url), t.customerTarget.url);
    customers.push(m);
    // ---------------------------------------------------------------- setup: one ACTIVE rental
    const r = await call(tr, S, m, "reserve_resource", {
      requestId: "p1a-vis-0001",
      resourceId: cfg.resourceId,
      durationSec: cfg.durationSec,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    const rentalId = r.data.rentalId as string;
    let a = await call(tr, S, m, "activate_rental", { rentalId });
    if (!a.ok && a.code === "PAYMENT_PENDING")
      a = await until("activation", async () => {
        const x = await call(tr, S, m, "activate_rental", { rentalId });
        return x.ok ? x : null;
      });
    assert.equal(a.ok, true, JSON.stringify(a));
    const truth = await until("every level ACTIVE", () => {
      const ls = levelStates(t, rentalId);
      return ls.length === 6 && ls.every((l) => l.providerState === "ACTIVE" && (l.compositeState ?? "ACTIVE") === "ACTIVE") ? ls : null;
    });
    tr.add(S, "ground_truth.levels", { levels: truth });

    // ---------------------------------------------------------------- V1 normal visibility
    const v1 = await readOnly("V1 normal", async () => {
      const list = await call(tr, S, m, "list_rentals", {});
      const comp = await call(tr, S, m, "get_composition", { rentalId });
      const ev = await call(tr, S, m, "get_payment_evidence", { rentalId });
      const pol = await call(tr, S, m, "get_policy", {});
      return { list, comp, ev, pol };
    });
    for (const e of Object.values(v1)) assert.equal((e as Envelope).mode, "MOCK");
    const item = v1.list.data.items.find((x: any) => x.rentalId === rentalId);
    assert.equal(item.category, "active");
    const root = v1.comp.data.root;
    assert.equal(root.kind, "composite");
    assert.equal(root.completeness, "COMPLETE");
    const nodes = walk(root);
    assert.equal(nodes.length, 6, "A, B, ads, venue, av, livestream");
    for (const l of truth.filter((x) => x.role)) {
      const n = byRole(root, l.role!);
      assert.ok(n, `node for role ${l.role}`);
      assert.equal(n.rentalStatus, l.providerState, `${l.role}: state matches the provider DB`);
      assert.equal(n.freshness, "LIVE");
      if (l.compositeState) assert.equal(n.compositeState, l.compositeState);
    }
    assert.equal(v1.comp.data.summary.leaves, 4);
    assert.equal(v1.comp.data.summary.activeLive, 4);
    assert.equal(v1.ev.data.customer.length, 1);
    assert.equal(v1.ev.data.customer[0].settlement, "mock");
    assert.equal(v1.ev.data.customer[0].txId, a.data.txId);
    for (const p of v1.ev.data.provider.payments) {
      assert.equal(p.evidenceSource, "mock");
      assert.equal(p.explorerUrl, null);
      assert.equal(p.confirmedRound, null);
    }
    assert.equal(v1.pol.data.policy, "configured");
    assert.equal(v1.pol.data.paymentsAllowed, true);
    gates["V1 normal visibility (active)"] = "PASS";
    answers["1. What am I renting?"] = v1.list.data.items.map((x: any) => ({
      rentalId: x.rentalId,
      resourceId: x.resourceId,
      category: x.category,
      state: x.state,
    }));
    answers["2. Which independent providers are in my package?"] = walk(root)
      .filter((n) => n.kind === "primitive")
      .map((n) => ({ path: n.path, resourceId: n.resourceId, providerId: n.providerId }));
    answers["3. Which underlying resources are usable now?"] = walk(root)
      .filter((n) => n.kind === "primitive")
      .map((n) => ({
        path: n.path,
        rentalStatus: n.rentalStatus,
        freshness: n.freshness,
        usable: n.rentalStatus === "ACTIVE" && n.freshness === "LIVE",
      }));
    answers["4. How much have I paid, and is it confirmed?"] = v1.ev.data.customer.map((p: any) => ({
      amount: p.amount,
      asaId: p.asaId,
      state: p.state,
      settlement: p.settlement,
      note: "MOCK settlement (simulated); no blockchain transaction",
    }));
    examples.list_rentals = v1.list;
    examples.get_composition = v1.comp;
    examples.get_payment_evidence = v1.ev;
    examples.get_policy = v1.pol;

    // ---------------------------------------------------------------- V2 downstream timeout (SIGSTOP)
    process.kill(victim.serverPid, "SIGSTOP");
    let frozen: Envelope;
    try {
      frozen = await readOnly("V2 timeout", () => call(tr, S, m, "get_composition", { rentalId }));
    } finally {
      process.kill(victim.serverPid, "SIGCONT");
    }
    const ls1 = byRole(frozen.data.root, "livestream");
    assert.equal(ls1.reason, "DOWNSTREAM_TIMEOUT", JSON.stringify(ls1));
    assert.equal(ls1.rentalStatus, "UNKNOWN");
    assert.equal(frozen.data.root.completeness, "PARTIAL");
    assert.equal(byRole(frozen.data.root, "venue").freshness, "LIVE");
    gates["V2 downstream timeout → UNKNOWN at the leaf"] = "PASS";
    examples.get_composition_timeout = frozen;

    // ---------------------------------------------------------------- V2 downstream offline (SIGKILL)
    await t.killPrimitive(victim.providerId);
    const offline = await readOnly("V2 offline", async () => ({
      comp: await call(tr, S, m, "get_composition", { rentalId }),
      list: await call(tr, S, m, "list_rentals", {}),
    }));
    const ls2 = byRole(offline.comp.data.root, "livestream");
    assert.equal(ls2.reason, "DOWNSTREAM_UNAVAILABLE");
    assert.equal(ls2.rentalStatus, "UNKNOWN");
    assert.notEqual(ls2.freshness, "LIVE");
    assert.ok(walk(offline.comp.data.root).every((n) => n.role === "livestream" || n.rentalStatus !== "UNKNOWN"));
    answers["5. If the livestream provider is offline, what is affected?"] = {
      affected: walk(offline.comp.data.root)
        .filter((n) => n.freshness !== "LIVE" || n.completeness === "PARTIAL")
        .map((n) => ({
          path: n.path || "(my rental)",
          rentalStatus: n.rentalStatus,
          lastObservedStatus: n.lastObservedStatus,
          freshness: n.freshness,
          reason: n.reason,
          completeness: n.completeness,
        })),
      unaffectedLive: walk(offline.comp.data.root)
        .filter((n) => n.kind === "primitive" && n.freshness === "LIVE")
        .map((n) => n.path),
    };
    examples.get_composition_offline = offline.comp;
    await t.restorePrimitive(victim.providerId);
    gates["V2 downstream offline → UNKNOWN, never ACTIVE"] = "PASS";

    // ---------------------------------------------------------------- V3 authorization and secrecy
    const other = await startCustomer(
      t,
      "visibility-other",
      t.customerHome("visibility-other", t.customerTarget.url),
      t.customerTarget.url,
    );
    customers.push(other);
    const B = t.composites.find((c) => c.providerId !== t.customerTarget.providerId)!;
    const otherProvider = await startCustomer(t, "visibility-b", t.customerHome("visibility-b", B.url), B.url);
    customers.push(otherProvider);
    const v3 = await readOnly("V3 authorization", async () => ({
      otherHome: await call(tr, S, other, "get_composition", { rentalId }),
      otherHomeEvidence: await call(tr, S, other, "get_payment_evidence", { rentalId }),
      otherHomeList: await call(tr, S, other, "list_rentals", {}),
      otherProvider: await call(tr, S, otherProvider, "get_composition", { rentalId }),
    }));
    assert.equal(v3.otherHome.code, "NO_CREDENTIAL");
    assert.equal(v3.otherHomeEvidence.code, "NO_CREDENTIAL");
    assert.equal(v3.otherHomeList.data.items.length, 0, "another home sees none of my rentals");
    assert.equal(v3.otherProvider.code, "NO_CREDENTIAL");
    const wrongKey = await fetch(`${t.customerTarget.url}/rentals/${rentalId}/composition`, {
      headers: { "X-Renter-Key": "rk_not_mine_0123456789abcdef0123456789abcdef" },
    });
    const noKey = await fetch(`${t.customerTarget.url}/rentals/${rentalId}/composition`);
    assert.equal(wrongKey.status, 404);
    assert.equal(noKey.status, 401);
    tr.add(S, "v3.http", {
      wrongRenterKey: { status: wrongKey.status, body: await wrongKey.json() },
      noRenterKey: { status: noKey.status, body: await noKey.json() },
    });
    gates["V3 authorization (other home, other provider, wrong/no renterKey)"] = "PASS";

    // ---------------------------------------------------------------- V1 history after release
    const rel = await call(tr, S, m, "release_rental", { rentalId });
    assert.equal(rel.ok, true, JSON.stringify(rel));
    await until(
      "release cascade",
      () => {
        const ls = levelStates(t, rentalId);
        return ls.every((l) => l.providerState === "ENDED" && l.obligations.every((o: any) => o.state === "done")) ? ls : null;
      },
      30_000,
    );
    const hist = await readOnly("V1 history", async () => ({
      comp: await call(tr, S, m, "get_composition", { rentalId }),
      list: await call(tr, S, m, "list_rentals", { category: "ended" }),
    }));
    const hn = walk(hist.comp.data.root);
    assert.ok(
      hn.every((n) => n.rentalStatus === "ENDED" && n.freshness === "LIVE"),
      JSON.stringify(hn.map((n) => [n.path, n.rentalStatus])),
    );
    const hob = hn.flatMap((n) => n.releaseObligations);
    assert.equal(hob.length, 5);
    assert.ok(hob.every((o: any) => o.state === "done" && o.evidenceRecorded));
    assert.ok(hist.list.data.items.some((x: any) => x.rentalId === rentalId));
    answers["7. After release, were all underlying resources released?"] = {
      nodes: hn.map((n) => ({ path: n.path || "(my rental)", rentalStatus: n.rentalStatus, endedAt: n.endedAt })),
      releaseObligations: hob,
    };
    examples.get_composition_after_release = hist.comp;
    gates["V1 history after release (every level ENDED, 5 releases done with evidence)"] = "PASS";
    // ---------------------------------------------------------------- V2 PAYMENT_PENDING + refund + mixed releases
    const mr = await call(tr, "visibility-refund", m, "reserve_resource", {
      requestId: "p1a-vis-0002",
      resourceId: cfg.resourceId,
      durationSec: cfg.durationSec,
    });
    assert.equal(mr.ok, true, JSON.stringify(mr));
    const rid2 = mr.data.rentalId as string;
    await until("every component HELD", () => {
      const ls = levelStates(t, rid2);
      return ls.length === 6 && ls.filter((l) => l.level === "primitive").every((l) => l.providerState === "HELD") ? ls : null;
    });
    await fetch(`${t.facUrl}/_mock/hold-next-settle`, { method: "POST", body: JSON.stringify({ count: 1 }) });
    const act = call(tr, "visibility-refund", m, "activate_rental", { rentalId: rid2 });
    await until("customer settle held", async () => ((await facilitatorEvidence(t)).held > 0 ? true : null));
    // While the customer's settlement is parked: signed and submitted, NOT confirmed.
    const pend = await call(tr, "visibility-refund", m, "get_payment_evidence", { rentalId: rid2 });
    assert.equal(pend.data.customer[0].settlement, "mock_pending", JSON.stringify(pend.data.customer));
    assert.notEqual(pend.data.customer[0].state, "confirmed");
    const pendList = await call(tr, "visibility-refund", m, "list_rentals", {});
    assert.equal(pendList.data.items.find((x: any) => x.rentalId === rid2).category, "pending");
    examples.get_payment_evidence_pending = pend;
    gates["V2 PAYMENT_PENDING shown as pending (mock_pending), not confirmed"] = "PASS";
    await t.killPrimitive(victim.providerId);
    await fetch(`${t.facUrl}/_mock/release-settle`, { method: "POST" });
    const a2 = await act;
    assert.notEqual(a2.ok && a2.data?.state, "ACTIVE");
    await until(
      "A on the refund path with a release outstanding",
      () => {
        const ls = levelStates(t, rid2);
        const A = ls.find((l) => l.level === "A")!;
        const open = ls.flatMap((l) => l.obligations).some((o: any) => o.kind === "release_component" && o.state !== "done");
        return ["REFUND_DUE", "REFUND_PENDING"].includes(A.compositeState ?? "") && open ? ls : null;
      },
      30_000,
    );
    const refund = await readOnly("V2 refund", async () => ({
      ev: await call(tr, "visibility-refund", m, "get_payment_evidence", { rentalId: rid2 }),
      comp: await call(tr, "visibility-refund", m, "get_composition", { rentalId: rid2 }),
      list: await call(tr, "visibility-refund", m, "list_rentals", { category: "refund" }),
    }));
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(refund.ev.data.refund.stage), JSON.stringify(refund.ev.data.refund));
    assert.notEqual(refund.ev.data.refund.stage, "REFUNDED");
    assert.ok(refund.list.data.items.some((x: any) => x.rentalId === rid2));
    assert.notEqual(refund.comp.data.root.rentalStatus, "ACTIVE");
    const obls = walk(refund.comp.data.root).flatMap((n) => n.releaseObligations);
    tr.add("visibility-refund", "release_obligations.mixed", { obligations: obls });
    assert.ok(
      obls.some((o: any) => o.state !== "done"),
      "a release is still outstanding while the provider is down",
    );
    answers["6. Do I have a refund pending?"] = {
      rentalId: rid2,
      refund: refund.ev.data.refund,
      compositionRefund: refund.comp.data.refund,
      outstandingReleases: obls.filter((o: any) => o.state !== "done"),
    };
    examples.get_payment_evidence_refund = refund.ev;
    examples.get_composition_refund = refund.comp;
    gates["V2 refund stage visible (REFUND_DUE/REFUND_PENDING), mixed release obligations"] = "PASS";
    await t.restorePrimitive(victim.providerId);
    await until(
      "releases closed after restore",
      () =>
        levelStates(t, rid2).every((l) => l.obligations.every((o: any) => o.kind !== "release_component" || o.state === "done"))
          ? true
          : null,
      60_000,
    );

    gates["V4 zero payment side effects (every read batch)"] = "PASS";

    for (const c of customers) leaks.push(...customerSecrets(c.home));
    // V3 secrecy: MCP logs carry none of this run's secrets either.
    for (const c of customers) assertNoSecrets(c.stderr(), [...leaks, ...t.secretValues]);
  } finally {
    for (const c of customers) await c.close().catch(() => {});
    const pidsBefore = t.pids().map((p) => p.pid);
    await t.teardown();
    await until("no topology process left", () => pidsBefore.every((p) => !isAlive(p)), 15_000);
    assert.ok(!existsSync(runDir), "run directory removed");
    tr.add("teardown", "clean", { processesLeft: pidsBefore.filter(isAlive).length, runDirRemoved: !existsSync(runDir) });
  }
  const transcript = {
    run: opts.label,
    mode: "MOCK",
    modeNote: "simulated payments: mock signer, mock facilitator, no TestNet/MainNet, no explorer links, loopback only",
    topology: "Customer MCP → Composite A (media-campaign) → { Composite B (event-production) → venue + av + livestream, ads }",
    gates,
    answers,
    examples,
    steps: tr.steps,
  };
  let serialized = JSON.stringify(transcript, null, 2).replaceAll(runDir, "<run>");
  assertNoSecrets(serialized, [...leaks, ...t.secretValues]);
  const findings = scanArtifact(serialized);
  assert.deepEqual(findings, [], "secret scan of the transcript");
  gates["V3 no secrets in tool output, transcript or MCP logs"] = "PASS";
  serialized = JSON.stringify({ ...transcript, gates }, null, 2).replaceAll(runDir, "<run>");
  return { transcript: { ...transcript, gates }, serialized };
}
