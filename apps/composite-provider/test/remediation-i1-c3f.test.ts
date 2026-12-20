// Owner-approved remediation I-1 / C3-F1 / C3-F2 (PR #11). Real loopback HTTP, mock payments,
// one FakeClock (no sleeps). Fault injection wraps the composite's outbound fetch only.
//
//  - I-1: token recovery (rotateAccessToken) is a REQUIRED member of the shared RentalProtocol;
//    the Composite Provider implements it for its customer-facing token and calls it on its
//    components (primitive or nested composite) through the ordinary protocol client.
//  - C3-F1: a component observed ACTIVE with our payment but whose activation reply (and token)
//    was lost is recovered by rotation, without waiting for the acquisition deadline.
//  - C3-F2: the customer refund and the component releases are independent durable obligations.
//
// Levels: L1 = a primitive provider's rotate through the composite's protocol client;
// L2 = a composite over primitives (component recovery + customer-facing rotation);
// nested composite (outer → inner composite → primitives) recovery is included as a preview.
// L3 (customer → composite → composite → primitives, both replies lost): recovery-l3.test.ts (PR #12).
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { newRenterKey } from "../../rental-server/test/helpers.ts";
import { ProtocolClient } from "../src/client.ts";
import { SecretBox } from "../src/secrets.ts";
import { MockRefunds, type Primitive, World } from "./world.ts";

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
const link = (c: C, id: string, role: string) => c.p.store.get(id)!.links.find((x) => x.role === role)!;
const holding = (c: C, id: string, role: string) => {
  const key = link(c, id, role).key;
  return rec(c, id).components.find((x) => x.key === key)!;
};
const intents = (c: C, id: string, role?: string) =>
  c.p.store.events(id).filter((e) => e.event === "component.payment_intent" && (!role || e.detail.role === role)).length;
const settles = () => ROLES.map((r) => prims[r].facilitator.settleCalls.length);
const events = (c: C, id: string, name: string) => c.p.store.events(id).filter((e) => e.event === name);

const urlOf = (input: unknown) => (typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
const hasPayment = (init?: RequestInit) => !!(init?.headers as Record<string, string> | undefined)?.["PAYMENT-SIGNATURE"];
type Rule = (url: string, init?: RequestInit) => Response | "forward-then-lose" | "drop-lost" | undefined;
function interceptor(rule: Rule) {
  return (async (input: unknown, init?: RequestInit) => {
    const act = rule(urlOf(input), init);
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
const isPaidActivate = (base: string, url: string, init?: RequestInit) =>
  url.startsWith(base) && url.endsWith("/activate") && hasPayment(init);
const isRotate = (base: string, url: string) => url.startsWith(base) && url.endsWith("/access-token/rotate");

async function rotate(base: string, rentalId: string, renterKey?: string) {
  const res = await fetch(`${base}/rentals/${rentalId}/access-token/rotate`, {
    method: "POST",
    headers: renterKey ? { "X-Renter-Key": renterKey } : {},
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** No secret (component or customer token) appears in any log line, composite event or provider trace. */
function assertNotLogged(c: C, secrets: string[]) {
  const logs = w.logLines.join("\n");
  const ev = JSON.stringify(c.p.store.db.prepare("SELECT * FROM composite_events").all());
  const traces = [c.p.db, ...ROLES.map((r) => prims[r].inst.db)].map((db) => JSON.stringify(db.prepare("SELECT * FROM app_trace").all()));
  for (const s of secrets) {
    assert.ok(s.length > 10);
    assert.ok(!logs.includes(s), "token not in logs");
    assert.ok(!ev.includes(s), "token not in composite events");
    for (const t of traces) assert.ok(!t.includes(s), "token not in provider traces");
  }
}

describe("I-1 L1 — primitive token recovery through the composite's protocol client", () => {
  test("rotate via ProtocolClient: new token valid, old invalid at once; wrong/missing renterKey rejected; nothing paid", async () => {
    const c = await w.composite("event-production", comps());
    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(rec(c, id).state, "ACTIVE");
    const l = link(c, id, "av");
    const before = settles();
    const client = new ProtocolClient("test-agent");

    const missing = await rotate(prims.av.url, l.componentRentalId!);
    assert.equal(missing.status, 401);
    const wrong = await client.rotateAccessToken(prims.av.url, l.componentRentalId!, newRenterKey());
    assert.equal(wrong.status, 404, "wrong key looks like an unknown rental");
    assert.equal(wrong.body.accessToken, undefined);
    const unknown = await client.rotateAccessToken(prims.av.url, "r_does_not_exist", l.renterKey);
    assert.equal(unknown.status, 404);

    const rot = await client.rotateAccessToken(prims.av.url, l.componentRentalId!, l.renterKey);
    assert.equal(rot.status, 200);
    const fresh = rot.body.accessToken as string;
    assert.notEqual(fresh, l.accessToken);
    assert.equal((await client.operate(l.accessUrl, l.resourceId, l.accessToken!, "power_on")).status, 403, "old token invalid at once");
    assert.equal((await client.operate(l.accessUrl, l.resourceId, fresh, "power_on")).status, 200);
    assert.deepEqual(settles(), before, "rotation never pays");
    assertNotLogged(c, [fresh, l.accessToken!]);
  });
});

describe("C3-F1 — lost component activation reply recovered by rotation (L2: composite over primitives)", () => {
  test("reply lost after the provider settled → token rotated on the next reconcile → composite ACTIVE before the deadline; never re-signed", async () => {
    const first = once();
    const c = await w.composite("event-production", comps(), {
      fetchImpl: interceptor((url, init) => (isPaidActivate(prims.livestream.url, url, init) && first() ? "forward-then-lose" : undefined)),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(r.act!.res.status, 202);
    assert.equal(holding(c, id, "livestream").paymentStatus, "unknown");
    assert.equal(prims.livestream.facilitator.settleCalls.length, 1, "the provider did settle it");
    const deadline = c.p.store.acquireDeadline(id)!;

    await c.p.reconciler.runOnce();
    assert.ok(w.clock.t < deadline, "no waiting for the deadline");
    assert.equal(rec(c, id).state, "ACTIVE");
    assert.equal(holding(c, id, "livestream").paymentStatus, "confirmed");
    assert.equal(events(c, id, "component.token_recovered").length, 1);
    assert.equal(intents(c, id, "livestream"), 1, "never re-signed");
    assert.deepEqual(settles(), [1, 1, 1], "every component paid exactly once");
    const sealed = c.p.store.db
      .prepare("SELECT access_token FROM component_links WHERE rental_id = ? AND key = ?")
      .get(id, link(c, id, "livestream").key) as { access_token: string };
    assert.ok(SecretBox.isSealed(sealed.access_token), "recovered token sealed at rest");

    const fin = await c.activate(id, r.renterKey, r.signed!.header);
    assert.equal(fin.res.status, 200);
    assert.equal((await c.operate(fin.body.accessToken, "livestream/start_stream")).status, 200, "recovered token works");
    assertNotLogged(c, [link(c, id, "livestream").accessToken!, fin.body.accessToken]);
  });

  test("rotation failure → retried on the next reconcile; no payment, no signature", async () => {
    const lose = once();
    let failRotate = true;
    const c = await w.composite("event-production", comps(), {
      fetchImpl: interceptor((url, init) => {
        if (isPaidActivate(prims.livestream.url, url, init) && lose()) return "forward-then-lose";
        if (failRotate && isRotate(prims.livestream.url, url)) return new Response("down", { status: 503 });
        return undefined;
      }),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "ACQUIRING");
    assert.equal(holding(c, id, "livestream").paymentStatus, "unknown");
    assert.equal(events(c, id, "component.token_recovery_failed").length, 1);
    assert.equal((await c.activate(id, r.renterKey, r.signed!.header)).body.accessToken, undefined, "still denied");
    failRotate = false;
    await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "ACTIVE");
    assert.equal(intents(c, id, "livestream"), 1);
    assert.deepEqual(settles(), [1, 1, 1]);
  });

  test("deadline passes before recovery → normal path (refund owed, release obligations); never ACTIVE", async () => {
    const lose = once();
    const refunds = new MockRefunds();
    const c = await w.composite("event-production", comps(), {
      refunds,
      fetchImpl: interceptor((url, init) => {
        if (isPaidActivate(prims.livestream.url, url, init) && lose()) return "forward-then-lose";
        if (isRotate(prims.livestream.url, url)) return new Response("down", { status: 503 });
        return undefined;
      }),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    await c.p.reconciler.runOnce();
    const s = rec(c, id);
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(s.state), s.state);
    assert.ok(s.obligations.some((o) => o.kind === "release_component" && o.target === link(c, id, "livestream").key));
    assert.equal(events(c, id, "component.token_recovered").length, 0);
    assert.equal(intents(c, id, "livestream"), 1);
    assert.deepEqual(settles(), [0, 1, 1], "venue never signed while livestream was unresolved; nothing re-signed");
  });
});

describe("I-1 L2 — customer-facing composite token rotation", () => {
  test("rotate: new token valid, old invalid; wrong / missing / unknown rejected without leak; concurrent rotations leave exactly one", async () => {
    const c = await w.composite("event-production", comps());
    const r = await c.rent();
    const id = r.body.rentalId as string;
    const t1 = r.act!.body.accessToken as string;
    assert.equal((await c.operate(t1, "av/power_on")).status, 200);
    const before = [...settles(), c.facilitator.settleCalls.length];

    assert.equal((await rotate(c.url, id)).status, 401);
    const wrong = await rotate(c.url, id, newRenterKey());
    assert.equal(wrong.status, 404);
    assert.equal(wrong.body.accessToken, undefined);
    assert.equal((await rotate(c.url, "r_nope", r.renterKey)).status, 404);

    const rot = await rotate(c.url, id, r.renterKey);
    assert.equal(rot.status, 200, JSON.stringify(rot.body));
    const t2 = rot.body.accessToken as string;
    assert.equal(rot.body.state, "ACTIVE");
    assert.equal(rot.body.composite.backing, "verified");
    assert.equal((await c.operate(t1, "av/power_on")).status, 403, "old token invalid at once");
    assert.equal((await c.operate(t2, "av/power_on")).status, 200);

    const many = await Promise.all(Array.from({ length: 6 }, () => rotate(c.url, id, r.renterKey)));
    assert.ok(many.every((m) => m.status === 200));
    const tokens = [t2, ...many.map((m) => m.body.accessToken as string)];
    assert.equal(new Set(tokens).size, tokens.length);
    const valid = [];
    for (const t of tokens) if ((await c.operate(t, "av/power_on")).status === 200) valid.push(t);
    assert.equal(valid.length, 1, "exactly one valid token");
    assert.deepEqual([...settles(), c.facilitator.settleCalls.length], before, "rotation never pays or settles");
    assertNotLogged(c, [t1, ...tokens]);
  });

  test("not ACTIVE / payment unconfirmed → explicit 409, no token (HELD, ACQUIRING, refund owed, ended)", async () => {
    const c = await w.composite("event-production", comps(), {
      fetchImpl: interceptor((url, init) =>
        url.startsWith(prims.livestream.url) && url.endsWith("/activate") && !hasPayment(init)
          ? new Response("upstream", { status: 503 })
          : undefined,
      ),
    });
    const held = await c.reserve();
    const h = await rotate(c.url, held.body.rentalId, held.renterKey);
    assert.deepEqual([h.status, h.body.error, h.body.accessToken], [409, "NOT_ACTIVE", undefined]);
    const cancelled = await fetch(`${c.url}/rentals/${held.body.rentalId}/cancel`, { method: "POST", headers: held.key });
    assert.equal(cancelled.status, 200);
    await c.p.reconciler.runOnce();

    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(rec(c, id).state, "ACQUIRING", "customer paid; backing not verified yet");
    const a = await rotate(c.url, id, r.renterKey);
    assert.deepEqual([a.status, a.body.error, a.body.accessToken], [409, "PAYMENT_IN_PROGRESS", undefined]);

    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    await c.p.reconciler.runOnce();
    const ro = await rotate(c.url, id, r.renterKey);
    assert.deepEqual([ro.status, ro.body.error, ro.body.accessToken], [409, "REFUND_OWED", undefined]);
  });

  test("ended composite → 409 RENTAL_ENDED, no token", async () => {
    const c = await w.composite("event-production", comps());
    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(rec(c, id).state, "ACTIVE");
    assert.equal((await c.release(id, r.renterKey)).status, 200);
    const e = await rotate(c.url, id, r.renterKey);
    assert.deepEqual([e.status, e.body.error, e.body.accessToken], [409, "RENTAL_ENDED", undefined]);
  });

  test("lost CUSTOMER activation reply → customer recovers by rotating the composite token (old pending token never handed out)", async () => {
    const c = await w.composite("event-production", comps());
    const r = await c.rent();
    const id = r.body.rentalId as string;
    // The customer never saw r.act's token (simulate loss): rotate instead of paying again.
    const before = c.facilitator.settleCalls.length;
    const rot = await rotate(c.url, id, r.renterKey);
    assert.equal(rot.status, 200);
    assert.equal((await c.operate(r.act!.body.accessToken, "venue/unlock")).status, 403);
    assert.equal((await c.operate(rot.body.accessToken, "venue/unlock")).status, 200);
    assert.equal(c.facilitator.settleCalls.length, before);
  });
});

describe("I-1 nested composite (outer → inner composite → primitives) — preview; L3 on PR #12", () => {
  test("outer's activation reply from the INNER composite lost → outer rotates the inner composite token → outer ACTIVE; customer rotates outer token", async () => {
    const ads = await w.primitive("ads");
    const inner = await w.composite("event-production", comps());
    const lose = once();
    const outer = await w.composite(
      "media-campaign",
      { event: { url: inner.url, deviceUrl: inner.deviceUrl }, ads: { url: ads.url, deviceUrl: ads.deviceUrl } },
      { fetchImpl: interceptor((url, init) => (isPaidActivate(inner.url, url, init) && lose() ? "forward-then-lose" : undefined)) },
    );
    const r = await outer.rent();
    const id = r.body.rentalId as string;
    assert.equal(r.act!.res.status, 202);
    assert.equal(inner.facilitator.settleCalls.length, 1, "inner composite paid once");
    await outer.p.reconciler.runOnce();
    assert.equal(rec(outer, id).state, "ACTIVE");
    assert.equal(events(outer, id, "component.token_recovered").length, 1);
    assert.equal(intents(outer, id, "event"), 1, "never re-signed");
    assert.equal(inner.facilitator.settleCalls.length, 1);
    for (const k of ROLES) assert.equal(prims[k].facilitator.settleCalls.length, 1, k);
    assert.equal(ads.facilitator.settleCalls.length, 1);

    const fin = await outer.activate(id, r.renterKey, r.signed!.header);
    assert.equal(fin.res.status, 200);
    assert.equal((await outer.operate(fin.body.accessToken, "event/av/power_on")).status, 200, "forwarded across both levels");
    const rot = await rotate(outer.url, id, r.renterKey);
    assert.equal(rot.status, 200);
    assert.equal((await outer.operate(fin.body.accessToken, "event/av/power_on")).status, 403);
    assert.equal((await outer.operate(rot.body.accessToken, "event/av/power_on")).status, 200);
    assertNotLogged(outer, [fin.body.accessToken, rot.body.accessToken, link(outer, id, "event").accessToken!]);
  });
});

describe("C3-F2 — customer refund and component releases are independent obligations", () => {
  test("refund completes while a component release is unknown; release completes later; agency loss recorded; restart keeps both", async () => {
    const refunds = new MockRefunds();
    refunds.evidence = "confirmed";
    const c = await w.composite("event-production", comps(), {
      refunds,
      fetchImpl: interceptor((url, init) => (isPaidActivate(prims.livestream.url, url, init) ? "drop-lost" : undefined)),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    assert.equal(holding(c, id, "livestream").paymentStatus, "unknown");
    const lsKey = link(c, id, "livestream").key;
    await prims.livestream.down();
    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    await c.p.reconciler.runOnce();
    // One reconcile: deadline → REFUND_DUE → refund intent persisted → sent → verified.
    let s = rec(c, id);
    assert.equal(s.state, "REFUNDED", "refund did not wait for the unknown release");
    assert.equal(refunds.prepared.length, 1);
    assert.equal(s.refundTxId, refunds.prepared[0]);
    assert.equal(s.obligations.find((o) => o.kind === "refund_customer")!.evidence, refunds.prepared[0]);
    assert.notEqual(s.obligations.find((o) => o.target === lsKey)!.state, "done", "release still open: provider down");
    assert.equal(holding(c, id, "livestream").paymentStatus, "unknown");

    const v = await c.view(id, r.renterKey);
    assert.equal(v.error, "REFUNDED");
    assert.equal(v.composite.refund.status, "refunded");
    assert.equal(v.composite.refund.txId, refunds.prepared[0]);
    const relLs = v.composite.releases.find((x: any) => x.role === "livestream");
    assert.equal(relLs.evidence, null);
    assert.notEqual(relLs.state, "done");

    // Accounting: refund owed + settled (with txIds), agency loss per signed component payment.
    const acct = c.p.store.accounting(id);
    const kinds = acct.map((a) => `${a.kind}:${a.role ?? ""}`).sort();
    assert.deepEqual(kinds, ["agency_loss:av", "agency_loss:livestream", "customer_refund_owed:", "customer_refund_settled:"]);
    const lsLoss = acct.find((a) => a.kind === "agency_loss" && a.role === "livestream")!;
    assert.equal(lsLoss.componentKey, lsKey);
    assert.equal(lsLoss.amount, link(c, id, "livestream").amount);
    assert.equal(lsLoss.txId, link(c, id, "livestream").paymentTxId);
    assert.equal(lsLoss.detail!.basis, "unknown_outcome");
    assert.equal(acct.find((a) => a.kind === "agency_loss" && a.role === "av")!.detail!.basis, "paid");
    assert.equal(acct.find((a) => a.kind === "customer_refund_settled")!.txId, refunds.prepared[0]);
    assert.equal(acct.find((a) => a.kind === "customer_refund_owed")!.amount, s.price);

    // Restart: both obligations preserved; the refund is not redone; the release keeps retrying.
    await c.restart();
    assert.ok(c.p.store.unfinished().includes(id), "open release keeps the rental on the reconcile list");
    await c.p.reconciler.runOnce();
    s = rec(c, id);
    assert.equal(s.state, "REFUNDED");
    assert.notEqual(s.obligations.find((o) => o.target === lsKey)!.state, "done");
    assert.equal(refunds.prepared.length, 1);
    assert.deepEqual(refunds.submitted, [refunds.prepared[0]]);
    assert.equal(c.p.store.accounting(id).length, 4, "accounting idempotent");

    // Provider back: the release completes independently, with provider evidence.
    await prims.livestream.up();
    await c.p.reconciler.runOnce();
    s = rec(c, id);
    const ob = s.obligations.find((o) => o.target === lsKey)!;
    assert.equal(ob.state, "done");
    assert.match(ob.evidence!, /^(released|cancelled|observed):/);
    assert.equal(s.state, "REFUNDED");
    assert.ok(!c.p.store.unfinished().includes(id));
    assert.equal(intents(c, id, "livestream"), 1, "never re-signed");
    assert.equal(prims.livestream.facilitator.settleCalls.length, 0);
    assert.equal(refunds.prepared.length, 1);
  });

  test("no REFUNDED without matching refund evidence", async () => {
    const refunds = new MockRefunds(); // evidence "unknown"
    const c = await w.composite("event-production", comps(), {
      refunds,
      fetchImpl: interceptor((url, init) =>
        url.startsWith(prims.livestream.url) && url.endsWith("/activate") && !hasPayment(init)
          ? new Response("x", { status: 503 })
          : undefined,
      ),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    for (let i = 0; i < 3; i++) await c.p.reconciler.runOnce();
    assert.equal(rec(c, id).state, "REFUND_PENDING");
    assert.equal((await c.view(id, r.renterKey)).composite.refund.status, "submitted");
    assert.ok(rec(c, id).obligations.some((o) => o.kind === "refund_customer" && o.state !== "done"));
    assert.ok(!c.p.store.accounting(id).some((a) => a.kind === "customer_refund_settled"));
    assert.ok(events(c, id, "refund.unverified").length >= 1);
  });

  test("crash between refund intent persist and send, with a release still unknown → restart resends the SAME txId", async () => {
    const refunds = new MockRefunds();
    let crashed = false;
    const c = await w.composite("event-production", comps(), {
      refunds,
      fetchImpl: interceptor((url, init) => (isPaidActivate(prims.livestream.url, url, init) ? "drop-lost" : undefined)),
      faults: (p) => {
        if (p === "after_refund_intent" && !crashed) {
          crashed = true;
          throw new Error("simulated crash");
        }
      },
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    await prims.livestream.down();
    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    await c.p.reconciler.runOnce();
    assert.ok(crashed);
    assert.equal(rec(c, id).state, "REFUND_DUE");
    const intent = c.p.store.refundIntent(id)!;
    assert.equal(intent.state, "prepared");
    assert.equal(refunds.sends.length, 0);

    await c.restart();
    await c.p.reconciler.runOnce();
    assert.equal(refunds.prepared.length, 1, "no new refund prepared");
    assert.deepEqual(refunds.sends, [intent.txId]);
    assert.equal(rec(c, id).state, "REFUND_PENDING");
    assert.equal(rec(c, id).refundTxId, intent.txId);
    const lsKey = link(c, id, "livestream").key;
    assert.notEqual(rec(c, id).obligations.find((o) => o.target === lsKey)!.state, "done", "release obligation preserved");
  });

  test("legacy RECOVERY_REQUIRED record is moved to REFUND_DUE and refunded without waiting; open releases kept", async () => {
    const refunds = new MockRefunds();
    const c = await w.composite("event-production", comps(), {
      refunds,
      fetchImpl: interceptor((url, init) => (isPaidActivate(prims.livestream.url, url, init) ? "drop-lost" : undefined)),
    });
    const r = await c.rent();
    const id = r.body.rentalId as string;
    await prims.livestream.down();
    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    // Simulate a record written by the previous version (deadline → RECOVERY_REQUIRED, refund held).
    c.p.store.save({
      ...rec(c, id),
      state: "RECOVERY_REQUIRED",
      obligations: [
        {
          id: `refund_customer:${id}`,
          kind: "refund_customer",
          target: rec(c, id).customerPaymentTxId!,
          amount: "150000",
          state: "open",
          evidence: null,
        },
        ...rec(c, id).components.map((x) => ({
          id: `release_component:${x.key}`,
          kind: "release_component" as const,
          target: x.key,
          state: "open" as const,
          evidence: null,
        })),
      ],
    });
    await c.p.reconciler.runOnce();
    const s = rec(c, id);
    assert.equal(s.state, "REFUND_PENDING");
    assert.ok(events(c, id, "composite.recovery_resolved").length === 1);
    assert.notEqual(s.obligations.find((o) => o.target === link(c, id, "livestream").key)!.state, "done");
  });
});
