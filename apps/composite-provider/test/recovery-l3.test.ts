// Gate I1 / C3-F1 at Level 3: recursive token recovery across every provider level (PR #12).
//
//   customer → composite A (media-campaign) ─┬─ event → composite B (event-production) ─┬─ venue / av / livestream
//                                            └─ ads   → primitive                       ┘
//
// Both lost replies happen in ONE rental: B loses a primitive's activation reply, and A loses B's
// activation reply. Each level recovers through the ordinary protocol's REQUIRED
// rotateAccessToken: never a new payment, never a new signature. Real loopback HTTP, MOCK
// payments only, one FakeClock, no sleeps.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { newRenterKey } from "../../rental-server/test/helpers.ts";
import { ProtocolClient } from "../src/client.ts";
import { type Composite, type Primitive, World } from "./world.ts";

const LEAVES = ["venue", "av", "livestream"] as const;

let w: World;
let p: Record<(typeof LEAVES)[number] | "ads", Primitive>;

beforeEach(async () => {
  w = await new World().init();
  p = {
    venue: await w.primitive("venue"),
    av: await w.primitive("av"),
    livestream: await w.primitive("livestream"),
    ads: await w.primitive("ads"),
  };
});
afterEach(() => w.close());

const urlOf = (input: unknown) => (typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
const hasPayment = (init?: RequestInit) => !!(init?.headers as Record<string, string> | undefined)?.["PAYMENT-SIGNATURE"];
/** Forward the paid activation to `base` once, then lose its reply (the provider did process it). */
function loseOnePaidActivationReply(base: string) {
  let used = false;
  return (async (input: unknown, init?: RequestInit) => {
    const url = urlOf(input);
    if (!used && url.startsWith(base) && url.endsWith("/activate") && hasPayment(init)) {
      used = true;
      await fetch(input as string, init);
      throw new TypeError("fetch failed (simulated: response lost)");
    }
    return fetch(input as string, init);
  }) as typeof fetch;
}
async function rotate(base: string, rentalId: string, renterKey?: string) {
  const res = await fetch(`${base}/rentals/${rentalId}/access-token/rotate`, {
    method: "POST",
    headers: renterKey ? { "X-Renter-Key": renterKey } : {},
  });
  return { status: res.status, body: (await res.json()) as any };
}
const linkOf = (c: Composite, id: string, role: string) => c.p.store.get(id)!.links.find((x) => x.role === role)!;
const eventsOf = (c: Composite, id: string, name: string) => c.p.store.events(id).filter((e) => e.event === name);
const rentalIdsAt = (c: Composite) => (c.p.db.prepare("SELECT rental_id AS id FROM rentals").all() as { id: string }[]).map((r) => r.id);

describe("Gate I1 — L3 recursive token recovery (customer → A → B → primitives)", () => {
  test("lost primitive reply under B and lost B reply under A are both recovered by rotation; customer rotates A; exactly one sign/settle per payment; no token logged", async () => {
    const B = await w.composite(
      "event-production",
      Object.fromEntries(LEAVES.map((r) => [r, { url: p[r].url, deviceUrl: p[r].deviceUrl }])),
      { fetchImpl: loseOnePaidActivationReply(p.livestream.url) },
    );
    const A = await w.composite(
      "media-campaign",
      { event: { url: B.url, deviceUrl: B.deviceUrl }, ads: { url: p.ads.url, deviceUrl: p.ads.deviceUrl } },
      { fetchImpl: loseOnePaidActivationReply(B.url) },
    );

    const r = await A.rent();
    const id = r.body.rentalId as string;
    assert.equal(r.act!.res.status, 202, "A cannot be ACTIVE yet: its reply from B was lost");
    const [bId] = rentalIdsAt(B);
    assert.equal(B.p.store.get(bId)!.rec.state, "ACQUIRING", "B lost the livestream reply");
    assert.equal(linkOf(A, id, "event").accessToken, null);
    assert.equal(p.livestream.facilitator.settleCalls.length, 1, "the leaf did settle (only its reply was lost)");
    assert.equal(p.venue.facilitator.settleCalls.length, 0, "B signs nothing new while an outcome is unresolved");
    assert.equal(B.facilitator.settleCalls.length, 1, "B paid once by A");

    // Level 2 (B): the primitive's lost reply is recovered by rotating the primitive token.
    await B.p.reconciler.runOnce();
    assert.equal(B.p.store.get(bId)!.rec.state, "ACTIVE");
    assert.equal(eventsOf(B, bId, "component.token_recovered").length, 1);
    // Level 3 (A): B's lost reply is recovered by rotating B's (composite) token.
    await A.p.reconciler.runOnce();
    assert.equal(A.p.store.get(id)!.rec.state, "ACTIVE");
    assert.equal(eventsOf(A, id, "component.token_recovered").length, 1);
    assert.ok(linkOf(A, id, "event").accessToken);

    // Exactly one signature and one settlement per payment, at every level.
    assert.equal(eventsOf(A, id, "component.payment_intent").length, 2, "A signed event + ads once each");
    assert.equal(eventsOf(B, bId, "component.payment_intent").length, 3, "B signed each leaf once");
    assert.equal(A.facilitator.settleCalls.length, 1, "customer paid once");
    assert.equal(B.facilitator.settleCalls.length, 1);
    for (const k of [...LEAVES, "ads"] as const) assert.equal(p[k].facilitator.settleCalls.length, 1, k);

    // Customer (Level 1 of the stack): activation retry delivers A's token; it works end to end.
    const fin = await A.activate(id, r.renterKey, r.signed!.header);
    assert.equal(fin.res.status, 200, JSON.stringify(fin.body));
    const t0 = fin.body.accessToken as string;
    assert.equal((await A.operate(t0, "event/livestream/start_stream")).status, 200, "recovered leaf token works through A and B");
    // The customer rotates A's token: the old one is invalid at once.
    const rot = await rotate(A.url, id, r.renterKey);
    assert.equal(rot.status, 200);
    const t1 = rot.body.accessToken as string;
    assert.notEqual(t1, t0);
    assert.equal((await A.operate(t0, "event/av/power_on")).status, 403, "old A token invalid");
    assert.equal((await A.operate(t1, "event/av/power_on")).status, 200);

    // Wrong / missing renter rejected at every level, without leaking a token.
    const client = new ProtocolClient("l3-test");
    const ev = linkOf(A, id, "event");
    const ls = linkOf(B, bId, "livestream");
    for (const [base, rid] of [
      [A.url, id],
      [B.url, ev.componentRentalId!],
      [p.livestream.url, ls.componentRentalId!],
    ] as const) {
      const wrong = await client.rotateAccessToken(base, rid, newRenterKey());
      assert.equal(wrong.status, 404, `${base}: wrong renter → 404`);
      assert.equal(wrong.body?.accessToken, undefined);
      assert.equal((await rotate(base, rid)).status, 401, `${base}: missing renter → 401`);
    }
    assert.equal(A.facilitator.settleCalls.length + B.facilitator.settleCalls.length, 2, "rotation never pays");

    // No token (customer, B's, or any leaf's) in any log line, composite journal or provider trace.
    const secrets = [t0, t1, ev.accessToken!, ls.accessToken!, linkOf(B, bId, "av").accessToken!, linkOf(A, id, "ads").accessToken!];
    const logs = w.logLines.join("\n");
    const journals = [A, B].map((c) => JSON.stringify(c.p.store.db.prepare("SELECT * FROM composite_events").all()));
    const traces = [A.p.db, B.p.db, ...Object.values(p).map((x) => x.inst.db)].map((db) =>
      JSON.stringify(db.prepare("SELECT * FROM app_trace").all()),
    );
    for (const s of secrets) {
      assert.ok(s && s.length > 10);
      assert.ok(!logs.includes(s), "token not in logs");
      for (const j of journals) assert.ok(!j.includes(s), "token not in composite events");
      for (const t of traces) assert.ok(!t.includes(s), "token not in provider traces");
    }
  });
});
