// PR #11 remediation (C3-P2-1..4): component outcome classification, acquisition deadline +
// RECOVERY_REQUIRED, write-ahead refunds, secrets at rest. Real loopback HTTP, mock payments,
// one FakeClock (no sleeps). Fault injection wraps the composite's outbound fetch only.
import assert from "node:assert/strict";
import { chmodSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { classifyOutcome } from "../src/client.ts";
import { orchestrationDbPath } from "../src/instance.ts";
import { InsecureFileError, SecretBox, SecretKeyError } from "../src/secrets.ts";
import { CompositeStore } from "../src/store.ts";
import { LegacyRefunds, MockRefunds, type Primitive, World } from "./world.ts";

const ROLES = ["venue", "av", "livestream"] as const;
type Role = (typeof ROLES)[number];

let w: World;
let prims: Record<Role, Primitive>;

beforeEach(async () => {
  w = await new World().init();
  prims = { venue: await w.primitive("venue"), av: await w.primitive("av"), livestream: await w.primitive("livestream") };
});
afterEach(() => w.close());

const comps = () => Object.fromEntries(ROLES.map((r) => [r, { url: prims[r].url, deviceUrl: prims[r].deviceUrl }]));
type C = Awaited<ReturnType<World["composite"]>>;
const rec = (c: C, id: string) => c.p.store.get(id)!.rec;
const holding = (c: C, id: string, role: Role) => {
  const l = c.p.store.get(id)!;
  const key = l.links.find((x) => x.role === role)!.key;
  return l.rec.components.find((x) => x.key === key)!;
};
const link = (c: C, id: string, role: Role) => c.p.store.get(id)!.links.find((x) => x.role === role)!;
const intents = (c: C, id: string, role?: Role) =>
  c.p.store.events(id).filter((e) => e.event === "component.payment_intent" && (!role || e.detail.role === role)).length;
const settles = () => ROLES.map((r) => prims[r].facilitator.settleCalls.length);

const urlOf = (input: unknown) => (typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
const hasPayment = (init?: RequestInit) => !!(init?.headers as Record<string, string> | undefined)?.["PAYMENT-SIGNATURE"];

/**
 * Outbound fetch wrapper. `rule` sees every composite → component call; return a Response to
 * replace it, "forward-then-lose" to deliver it and then lose the reply, or undefined to pass.
 */
function interceptor(rule: (url: string, init?: RequestInit) => Response | "forward-then-lose" | "drop-lost" | undefined) {
  return (async (input: unknown, init?: RequestInit) => {
    const url = urlOf(input);
    const act = rule(url, init);
    if (act === "drop-lost") throw new TypeError("fetch failed (simulated: request never arrived)");
    if (act === "forward-then-lose") {
      await fetch(input as string, init);
      throw new TypeError("fetch failed (simulated: response lost)");
    }
    if (act) return act;
    return fetch(input as string, init);
  }) as typeof fetch;
}
const once = () => {
  let used = false;
  return () => {
    if (used) return false;
    used = true;
    return true;
  };
};
const typed = (status: number) => new Response(JSON.stringify({ error: `MOCK_${status}`, message: "injected" }), { status });

describe("client outcome classification (C3-P2-4)", () => {
  test("typed 4xx before signing is definitive; everything else, and anything after signing, is unknown", () => {
    const r = (status: number, body: unknown = { error: "X" }) => ({ status, body, headers: null });
    for (const s of [400, 401, 403, 404, 409, 422])
      assert.equal(classifyOutcome(r(s), { success: [200], paymentSigned: false }), "definitive_rejection", String(s));
    assert.equal(classifyOutcome(r(409, { nope: 1 }), { success: [200], paymentSigned: false }), "unknown", "untyped 4xx");
    assert.equal(classifyOutcome(r(500), { success: [200], paymentSigned: false }), "unknown");
    assert.equal(classifyOutcome(r(0, { error: "TRANSPORT" }), { success: [200], paymentSigned: false }), "unknown");
    for (const s of [0, 202, 400, 401, 402, 403, 404, 409, 410, 500, 502, 503])
      assert.equal(classifyOutcome(r(s), { success: [200], paymentSigned: true }), "unknown", `signed ${s}`);
    assert.equal(classifyOutcome(r(200), { success: [200], paymentSigned: true }), "success");
  });
});

describe("C3-P2-4 — component reply after a signed payment is never definitive", () => {
  for (const status of [400, 401, 403, 404, 409, 500]) {
    test(`HTTP ${status} after signing → UNRESOLVED, no re-sign, access denied → later reconciled to confirmed with the SAME txId`, async () => {
      let inject = true;
      const c = await w.composite("event-production", comps(), {
        fetchImpl: interceptor((url, init) =>
          inject && url.startsWith(prims.livestream.url) && url.endsWith("/activate") && hasPayment(init) ? typed(status) : undefined,
        ),
      });
      const r = await c.rent();
      const id = r.body.rentalId as string;
      assert.equal(r.act!.res.status, 202, "customer sees SETTLING, never a failure");
      assert.equal(r.act!.body.accessToken, undefined, "no access while unresolved");
      assert.equal(rec(c, id).state, "ACQUIRING");
      assert.equal(holding(c, id, "livestream").paymentStatus, "unknown");
      const ev = c.p.store.events(id).find((e) => e.event === "component.payment_unknown")!;
      assert.equal(ev.detail.status, status);
      assert.equal(ev.detail.classification, "unknown");
      assert.equal(intents(c, id, "livestream"), 1);
      assert.equal(intents(c, id, "venue"), 0, "no NEW component payment signed while one is unresolved");
      const tx = link(c, id, "livestream").paymentTxId;

      // Retried customer activation stays denied while anything is unresolved.
      const again = await c.activate(id, r.renterKey, r.signed!.header);
      assert.equal(again.res.status, 202);
      assert.equal(again.body.accessToken, undefined);

      assert.equal(intents(c, id, "livestream"), 1, "the retry resent the persisted payment, no new signature");
      assert.equal(prims.livestream.facilitator.settleCalls.length, 0);

      // Reconciliation: re-observe (HELD: the payment never arrived) → resend the SAME payment.
      inject = false;
      await c.p.reconciler.runOnce();
      assert.equal(rec(c, id).state, "ACTIVE");
      assert.equal(intents(c, id, "livestream"), 1, "never re-signed");
      assert.deepEqual(prims.livestream.facilitator.settleCalls, [tx], "the original txId settled once");
      assert.deepEqual(settles(), [1, 1, 1]);
      const fin = await c.activate(id, r.renterKey, r.signed!.header);
      assert.equal(fin.res.status, 200);
      assert.equal(typeof fin.body.accessToken, "string");
      assert.equal((await c.operate(fin.body.accessToken, "livestream/start_stream")).status, 200);
    });
  }

  test("typed 4xx BEFORE any signature is a definitive rejection (no payment signed for that component)", async () => {
    const c = await w.composite("event-production", comps(), {
      fetchImpl: interceptor((url, init) =>
        url.startsWith(prims.livestream.url) && url.endsWith("/activate") && !hasPayment(init) ? typed(409) : undefined,
      ),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(r.act!.res.status, 409);
    assert.equal(holding(c, id, "livestream").paymentStatus, "failed");
    assert.equal(intents(c, id, "livestream"), 0);
    assert.equal(rec(c, id).state === "REFUND_DUE" || rec(c, id).state === "REFUND_PENDING", true);
  });

  test("lost response after the provider processed the payment: no second signature; tokenless backing stays denied; deadline → refund owed", async () => {
    const first = once();
    const refunds = new MockRefunds();
    const c = await w.composite("event-production", comps(), {
      refunds,
      fetchImpl: interceptor((url, init) =>
        url.startsWith(prims.livestream.url) && url.endsWith("/activate") && hasPayment(init) && first() ? "forward-then-lose" : undefined,
      ),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(r.act!.res.status, 202);
    assert.equal(holding(c, id, "livestream").paymentStatus, "unknown");
    assert.equal(prims.livestream.facilitator.settleCalls.length, 1, "the provider did settle it");

    await c.p.reconciler.runOnce();
    // Observed ACTIVE, but the component token was in the lost reply: never ACTIVE without it.
    assert.equal(rec(c, id).state, "ACQUIRING");
    assert.equal(link(c, id, "livestream").accessToken, null);
    assert.ok(c.p.store.events(id).some((e) => e.event === "component.token_missing"));
    assert.equal(intents(c, id, "livestream"), 1, "no second signature after an unknown outcome");
    assert.equal(prims.livestream.facilitator.settleCalls.length, 1);
    assert.equal((await c.activate(id, r.renterKey, r.signed!.header)).body.accessToken, undefined, "still denied");

    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    await c.p.reconciler.runOnce();
    const s = rec(c, id);
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(s.state), s.state);
    assert.ok(s.obligations.some((o) => o.kind === "refund_customer"));
    assert.ok(s.obligations.some((o) => o.kind === "release_component" && o.target === link(c, id, "livestream").key));
    assert.notEqual(s.state, "ACTIVE");
  });

  test("component provider restarts while the payment is in flight → unknown → reconciled after it is back (and after a composite restart)", async () => {
    const first = once();
    const c = await w.composite("event-production", comps(), {
      fetchImpl: interceptor((url, init) =>
        url.startsWith(prims.livestream.url) && url.endsWith("/activate") && hasPayment(init) && first() ? "drop-lost" : undefined,
      ),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(holding(c, id, "livestream").paymentStatus, "unknown");
    await prims.livestream.down();
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "ACQUIRING", "provider down: still unknown, never failed");
    assert.equal(holding(c, id, "livestream").paymentStatus, "unknown");
    await c.restart();
    await prims.livestream.up();
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "ACTIVE");
    assert.equal(intents(c, id, "livestream"), 1);
    assert.deepEqual(settles(), [1, 1, 1]);
  });

  test("unresolved component stays denied through the deadline: RECOVERY_REQUIRED keeps obligations, no refund until provider evidence", async () => {
    const refunds = new MockRefunds();
    const c = await w.composite("event-production", comps(), {
      refunds,
      fetchImpl: interceptor((url, init) =>
        url.startsWith(prims.livestream.url) && url.endsWith("/activate") && hasPayment(init) ? "drop-lost" : undefined,
      ),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    await prims.livestream.down();
    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    await c.p.reconciler.runOnce();
    let s = rec(c, id);
    assert.equal(s.state, "RECOVERY_REQUIRED");
    assert.equal(holding(c, id, "livestream").paymentStatus, "unknown", "still unresolved, not failed");
    const lsKey = link(c, id, "livestream").key;
    assert.notEqual(s.obligations.find((o) => o.target === lsKey)!.state, "done");
    assert.ok(s.obligations.some((o) => o.kind === "refund_customer" && o.state !== "done"));
    assert.equal(refunds.prepared.length, 0, "no refund while a component is unresolved");
    const v = await c.view(id, r.renterKey);
    assert.equal(v.error, "REFUND_OWED");
    assert.equal(v.composite.refund.liability, "150000");
    const act = await c.activate(id, r.renterKey, r.signed!.header);
    assert.equal(act.res.status, 409);
    assert.equal(act.body.accessToken, undefined);
    assert.equal(intents(c, id, "livestream"), 1);

    // Recovery survives a composite restart; provider back → evidence → REFUND_DUE → refund.
    await c.restart();
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "RECOVERY_REQUIRED");
    await prims.livestream.up();
    await c.p.reconciler.runOnce();
    s = rec(c, id);
    assert.equal(s.obligations.find((o) => o.target === lsKey)!.state, "done");
    assert.equal(s.state, "REFUND_PENDING");
    assert.equal(refunds.prepared.length, 1);
    assert.equal(intents(c, id, "livestream"), 1);
    assert.equal(prims.livestream.facilitator.settleCalls.length, 0, "the unknown payment never arrived and was never re-signed");
  });
});

describe("C3-P2-2 — persisted acquisition deadline (injected clock)", () => {
  test("deadline is persisted at ACQUIRING, survives restart, and expiry never activates (even if the provider recovers)", async () => {
    let block = true;
    const c = await w.composite("event-production", comps(), {
      fetchImpl: interceptor((url, init) =>
        block && url.startsWith(prims.livestream.url) && url.endsWith("/activate") && !hasPayment(init)
          ? new Response("upstream", { status: 503 })
          : undefined,
      ),
    });
    const t0 = w.clock.t;
    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(rec(c, id).state, "ACQUIRING");
    const deadline = c.p.store.acquireDeadline(id);
    assert.equal(deadline, t0 + c.cfg.composition.acquisitionDeadlineSec);
    assert.ok(
      c.p.store.events(id).some((e) => e.event === "component.prepay_unknown"),
      "untyped 503 before signing = unknown",
    );

    await c.restart();
    assert.equal(c.p.store.acquireDeadline(id), deadline, "recovered, not reset");
    w.clock.advance(deadline! - w.clock.t - 1);
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "ACQUIRING");
    assert.equal(c.p.store.acquireDeadline(id), deadline);

    w.clock.advance(1);
    block = false; // provider healthy again exactly at the deadline: still never ACTIVE
    await c.p.reconciler.runOnce();
    const s = rec(c, id);
    assert.equal(s.state, "REFUND_DUE", "nothing was signed for livestream: outcome known → refund owed");
    assert.ok(c.p.store.events(id).some((e) => e.event === "composite.acquisition_deadline"));
    assert.ok(s.obligations.some((o) => o.kind === "refund_customer" && o.state === "open"));
    assert.equal(s.obligations.filter((o) => o.kind === "release_component").length, 3);
    assert.equal(intents(c, id, "livestream"), 0, "no payment authorized after the deadline");
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "REFUND_DUE", "manual refunds: stays owed, obligation open");
    assert.ok(rec(c, id).obligations.every((o) => o.kind !== "release_component" || o.state === "done"));
  });
});

describe("C3-P2-1 — write-ahead refund intent", () => {
  const toRefundDue = async (c: C) => {
    const r = await c.rent();
    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    return r;
  };
  const blockLivestream = () =>
    interceptor((url, init) =>
      url.startsWith(prims.livestream.url) && url.endsWith("/activate") && !hasPayment(init)
        ? new Response("x", { status: 503 })
        : undefined,
    );

  test("crash between persisting the intent and sending it → restart resends the SAME txId, never prepares a new one", async () => {
    const refunds = new MockRefunds();
    let crashed = false;
    const c = await w.composite("event-production", comps(), {
      refunds,
      fetchImpl: blockLivestream(),
      faults: (p) => {
        if (p === "after_refund_intent" && !crashed) {
          crashed = true;
          throw new Error("simulated crash");
        }
      },
    });
    const r = await toRefundDue(c);
    const id = r.body.rentalId as string;
    await c.p.reconciler.runOnce();
    assert.ok(crashed);
    assert.equal(rec(c, id).state, "REFUND_DUE");
    assert.equal(refunds.prepared.length, 1);
    assert.equal(refunds.sends.length, 0, "crash before send");
    const intent = c.p.store.refundIntent(id)!;
    assert.equal(intent.state, "prepared");
    assert.equal(intent.txId, refunds.prepared[0]);

    await c.restart();
    await c.p.reconciler.runOnce();
    assert.equal(refunds.prepared.length, 1, "no new refund intent");
    assert.deepEqual(refunds.sends, [intent.txId]);
    assert.equal(rec(c, id).state, "REFUND_PENDING");
    assert.equal(rec(c, id).refundTxId, intent.txId);
    refunds.evidence = "confirmed";
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "REFUNDED");
  });

  test("send outcome unknown → stays REFUND_DUE and the SAME intent is resent", async () => {
    const refunds = new MockRefunds();
    refunds.sendResult = "unknown";
    const c = await w.composite("event-production", comps(), { refunds, fetchImpl: blockLivestream() });
    const r = await toRefundDue(c);
    const id = r.body.rentalId as string;
    await c.p.reconciler.runOnce();
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "REFUND_DUE");
    assert.equal(refunds.prepared.length, 1);
    assert.ok(refunds.sends.length >= 2);
    assert.deepEqual(refunds.submitted, [refunds.prepared[0]]);
    refunds.sendResult = "sent";
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "REFUND_PENDING");
    assert.equal(rec(c, id).refundTxId, refunds.prepared[0]);
  });

  test("legacy one-step submit: crash after the write-ahead marker → never submitted again automatically", async () => {
    const refunds = new LegacyRefunds();
    let crashed = false;
    const c = await w.composite("event-production", comps(), {
      refunds,
      fetchImpl: blockLivestream(),
      faults: (p) => {
        if (p === "after_refund_intent" && !crashed) {
          crashed = true;
          throw new Error("simulated crash");
        }
      },
    });
    const r = await toRefundDue(c);
    const id = r.body.rentalId as string;
    await c.p.reconciler.runOnce();
    await c.restart();
    await c.p.reconciler.runOnce();
    await c.p.reconciler.runOnce();
    assert.equal(refunds.submitted.length, 0, "outcome unknown: no automatic resubmission");
    assert.equal(rec(c, id).state, "REFUND_DUE");
    assert.equal(c.p.store.refundIntent(id)!.state, "submit_started");
    assert.ok(c.p.store.events(id).some((e) => e.event === "refund.submit_outcome_unknown"));
    assert.ok(rec(c, id).obligations.some((o) => o.kind === "refund_customer" && o.state !== "done"));
  });
});

describe("C3-P2-4 — reserve outcome unknown keeps the release obligation", () => {
  test("reserve reply lost after the component held → composite refused, obligation replays the idempotent reserve and releases the hold", async () => {
    const first = once();
    const c = await w.composite("event-production", comps(), {
      fetchImpl: interceptor((url, init) =>
        url === `${prims.av.url}/rentals` && init?.method === "POST" && first() ? "forward-then-lose" : undefined,
      ),
    });
    const r = await c.reserve();
    assert.equal(r.res.status, 409);
    const id = r.body.rentalId as string;
    await c.p.reconciler.runOnce();
    const l = link(c, id, "av");
    assert.ok(l.componentRentalId, "the lost reservation was found by replaying the same idempotency key");
    const ob = rec(c, id).obligations.find((o) => o.target === l.key)!;
    assert.equal(ob.state, "done");
    assert.notEqual(ob.evidence, "no_component_rental");
    const rows = prims.av.inst.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as { n: number };
    assert.equal(rows.n, 1, "no duplicate component hold");
    assert.ok(["ENDED", "EXPIRED"].includes((await prims.av.view(l.componentRentalId!, l.renterKey)).state));
  });
});

describe("C3-P2-3 — secrets at rest and file permissions", () => {
  test("renterKeys and tokens are sealed in the DB; DB, WAL and key file are 0600", async () => {
    const c = await w.composite("event-production", comps());
    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(rec(c, id).state, "ACTIVE");
    const rows = c.p.store.db.prepare("SELECT renter_key, access_token FROM component_links WHERE rental_id = ?").all(id) as any[];
    const plain = c.p.store.get(id)!.links;
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.ok(SecretBox.isSealed(row.renter_key));
      assert.ok(SecretBox.isSealed(row.access_token));
    }
    const dump = JSON.stringify(c.p.store.db.prepare("SELECT * FROM component_links").all());
    const dump2 = JSON.stringify(c.p.store.db.prepare("SELECT * FROM composite_rentals").all());
    const events = JSON.stringify(c.p.store.db.prepare("SELECT * FROM composite_events").all());
    for (const l of plain) {
      assert.ok(l.renterKey.length > 20 && l.accessToken!.length > 10);
      for (const d of [dump, dump2, events]) {
        assert.ok(!d.includes(l.renterKey), "renterKey not in plaintext");
        assert.ok(!d.includes(l.accessToken!), "token not in plaintext");
      }
    }
    const dbPath = orchestrationDbPath(c.cfg.dbPath);
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}.key`])
      if (existsSync(f)) assert.equal(statSync(f).mode & 0o777, 0o600, f);
    assert.ok(existsSync(`${dbPath}.key`));
  });

  test("group/world-accessible DB or key file → refuse to start", () => {
    const dir = w.dir;
    const p = join(dir, "perm.sqlite");
    new CompositeStore(p, () => 1).close();
    chmodSync(p, 0o644);
    assert.throws(() => new CompositeStore(p, () => 1), InsecureFileError);
    chmodSync(p, 0o600);
    chmodSync(`${p}.key`, 0o640);
    assert.throws(() => new CompositeStore(p, () => 1), InsecureFileError);
    chmodSync(`${p}.key`, 0o600);
    new CompositeStore(p, () => 1).close();
  });

  test("wrong key cannot open; sealed values are bound to their row; legacy plaintext is sealed on open", () => {
    const p = join(w.dir, "seal.sqlite");
    const key = Buffer.alloc(32, 7);
    const s = new CompositeStore(p, () => 1, { secretsKey: key });
    s.db.exec(`INSERT INTO composite_rentals (rental_id, resource_id, manifest_id, duration_sec, payer, phase, state, record_json, pending_token, created_at, updated_at)
      VALUES ('r1','x','m',60,'P','open','HELD','{}','LEGACY-CUSTOMER-TOKEN',1,1), ('r2','x','m',60,'P','open','HELD','{}',NULL,1,1)`);
    const ins = `INSERT INTO component_links (rental_id, key, role, provider_id, provider_url, access_url, resource_id, duration_sec, amount, pay_to, idempotency_key, renter_key, access_token)
      VALUES (?, 'k', 'role', 'p', 'http://a', 'http://b', 'res', 60, '1', 'PT', 'idem', ?, ?)`;
    s.db.prepare(ins).run("r1", "LEGACY-RENTER-KEY", "LEGACY-TOKEN");
    s.close();
    const s2 = new CompositeStore(p, () => 1, { secretsKey: key });
    const row = s2.db.prepare("SELECT renter_key, access_token FROM component_links WHERE rental_id = 'r1'").get() as any;
    assert.ok(SecretBox.isSealed(row.renter_key) && SecretBox.isSealed(row.access_token), "migrated in place");
    assert.equal(s2.get("r1")!.links[0].renterKey, "LEGACY-RENTER-KEY");
    assert.equal(s2.get("r1")!.links[0].accessToken, "LEGACY-TOKEN");
    assert.equal(s2.takePendingToken("r1"), "LEGACY-CUSTOMER-TOKEN");
    // Copy r1's sealed renter key into another row: GCM additional data refuses it.
    s2.db.prepare(ins).run("r2", row.renter_key, null);
    assert.throws(() => s2.get("r2"), SecretKeyError);
    s2.close();
    const s3 = new CompositeStore(p, () => 1, { secretsKey: Buffer.alloc(32, 9) });
    assert.throws(() => s3.get("r1"), SecretKeyError);
    s3.close();
  });
});
