// Task 011 Phase 1A: GET /rentals/:id/composition — authorization, disclosure, failure visibility
// (offline / timeout / invalid downstream), refund stages, limits, and zero side effects.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { CompositionResponse } from "@payg/rental-domain";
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
const getComposition = async (base: string, id: string, headers: Record<string, string>) => {
  const res = await fetch(`${base}/rentals/${id}/composition`, { headers });
  return { status: res.status, body: (await res.json()) as any };
};

/** Rent the composite and run the reconciler until it is ACTIVE. */
async function activeComposite(fetchImpl?: typeof fetch) {
  const c = await w.composite("event-production", comps(), fetchImpl ? { fetchImpl } : {});
  const r = await c.rent();
  assert.equal(r.act?.res.status, 200, JSON.stringify(r.act?.body));
  const id = r.body.rentalId as string;
  for (let i = 0; i < 5 && c.p.store.get(id)!.rec.state !== "ACTIVE"; i++) await c.p.reconciler.runOnce();
  assert.equal(c.p.store.get(id)!.rec.state, "ACTIVE");
  return { c, id, renterKey: r.renterKey, r };
}

/** Everything the composite stores for a rental, as a fingerprint (zero side effects check). */
const fingerprint = (c: Awaited<ReturnType<typeof activeComposite>>["c"], id: string) =>
  JSON.stringify({
    loaded: c.p.store.get(id),
    events: c.p.store.events(id).length,
    refund: c.p.store.refundIntent(id),
    accounting: c.p.store.accounting(id),
  });

describe("Task 011 Phase 1A: composition endpoint", () => {
  test("V1: full tree, LIVE states match the providers, schema-valid, nothing secret or internal disclosed", async () => {
    const { c, id, renterKey, r } = await activeComposite();
    const before = fingerprint(c, id);
    const g = await getComposition(c.url, id, { "X-Renter-Key": renterKey });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    const v = CompositionResponse.parse(g.body);
    assert.equal(v.mode, "MOCK");
    assert.equal(v.rentalId, id);
    assert.equal(v.root.kind, "composite");
    assert.equal(v.root.rentalStatus, "ACTIVE");
    assert.equal(v.root.compositeState, "ACTIVE");
    assert.equal(v.root.paymentStatus, "confirmed");
    assert.equal(v.root.completeness, "COMPLETE");
    assert.ok(v.root.manifestHash);
    assert.deepEqual(v.root.children.map((x) => x.role).sort(), [...ROLES].sort());
    const links = c.p.store.get(id)!.links;
    for (const n of v.root.children) {
      const l = links.find((x) => x.role === n.role)!;
      const p = await prims[n.role as (typeof ROLES)[number]].view(l.componentRentalId!, l.renterKey);
      assert.equal(n.rentalStatus, p.state, `${n.role} matches its provider`);
      assert.equal(n.freshness, "LIVE");
      assert.equal(n.acquisition, "ACQUIRED");
      assert.equal(n.kind, "primitive");
      assert.equal(n.path, n.role);
    }
    // Disclosure: no downstream credentials, ids, txIds, amounts or URLs (category C).
    const raw = JSON.stringify(g.body);
    // providerId is the PUBLIC manifest identity (normalized URL + "#" + payTo); outside it, no URL.
    const withoutIds = JSON.stringify(g.body, (k, val) => (k === "providerId" ? undefined : val));
    for (const l of links) {
      assert.ok(!withoutIds.includes(l.providerUrl), "no provider URL outside the public providerId");
      for (const s of [l.renterKey, l.componentRentalId, l.paymentTxId, l.accessToken, l.idempotencyKey]) {
        if (s) assert.ok(!raw.includes(s), `link field not disclosed (${s.slice(0, 6)}…)`);
      }
      assert.ok(!raw.includes(`"${l.amount}"`), "component cost not disclosed");
    }
    assert.ok(!raw.includes(renterKey));
    assert.ok(!raw.includes(String(r.act?.body.accessToken ?? "§")));
    assert.ok(!/explorer|lora\.algokit|confirmedRound/.test(raw));
    assert.equal(fingerprint(c, id), before, "the read changed nothing in the orchestration store");
  });

  test("V3: no key → 401, wrong key / unknown rental → 404 with the same body as GET /rentals/:id", async () => {
    const { c, id } = await activeComposite();
    const none = await getComposition(c.url, id, {});
    assert.equal(none.status, 401);
    const wrong = await getComposition(c.url, id, { "X-Renter-Key": "rk_wrong_0123456789abcdef0123456789abcdef" });
    const unknown = await getComposition(c.url, "r_doesnotexist", { "X-Renter-Key": "rk_wrong_0123456789abcdef0123456789abcdef" });
    const plain = await (
      await fetch(`${c.url}/rentals/${id}`, { headers: { "X-Renter-Key": "rk_wrong_0123456789abcdef0123456789abcdef" } })
    ).json();
    assert.equal(wrong.status, 404);
    assert.deepEqual(wrong.body, unknown.body, "no existence leak");
    assert.deepEqual(wrong.body, plain);
    // agentRef alone never authorizes
    const ref = await getComposition(c.url, id, { "X-Agent-Ref": "customer-agent" });
    assert.equal(ref.status, 401);
  });

  test("limits: malformed headers → 400, depth over the limit → 422", async () => {
    const { c, id, renterKey } = await activeComposite();
    assert.equal((await getComposition(c.url, id, { "X-Renter-Key": renterKey, "X-PAYG-Composition-Depth": "x" })).status, 400);
    assert.equal((await getComposition(c.url, id, { "X-Renter-Key": renterKey, "X-PAYG-Composition-Budget-Ms": "-1" })).status, 400);
    const deep = await getComposition(c.url, id, { "X-Renter-Key": renterKey, "X-PAYG-Composition-Depth": "5" });
    assert.equal(deep.status, 422);
    assert.equal(deep.body.error, "COMPOSITION_TOO_DEEP");
  });

  test("V2: provider offline → that node UNKNOWN (last observation kept separately), never ACTIVE; tree PARTIAL", async () => {
    const { c, id, renterKey } = await activeComposite();
    await prims.livestream.down();
    const g = await getComposition(c.url, id, { "X-Renter-Key": renterKey });
    assert.equal(g.status, 200);
    const v = CompositionResponse.parse(g.body);
    const ls = v.root.children.find((n) => n.role === "livestream")!;
    assert.equal(ls.rentalStatus, "UNKNOWN");
    assert.notEqual(ls.freshness, "LIVE");
    assert.equal(ls.reason, "DOWNSTREAM_UNAVAILABLE");
    assert.equal(ls.completeness, "PARTIAL");
    if (ls.freshness === "STALE") assert.ok(ls.observedAt !== null && ls.lastObservedStatus !== null);
    assert.equal(v.root.completeness, "PARTIAL");
    for (const n of v.root.children.filter((x) => x.role !== "livestream")) assert.equal(n.freshness, "LIVE");
    await prims.livestream.up();
  });

  test("V2: downstream timeout → DOWNSTREAM_TIMEOUT within the request bound; invalid response → INVALID_RESPONSE", async () => {
    let mode: "ok" | "hang" | "junk" = "ok";
    const wrapped = (async (input: unknown, init?: RequestInit) => {
      const url = urlOf(input);
      const isLsRead = url.startsWith(prims.livestream.url) && (init?.method ?? "GET") === "GET" && url.includes("/rentals/");
      if (isLsRead && mode === "hang")
        return new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason)));
      if (isLsRead && mode === "junk") return Response.json({ resourceId: 42, state: ["ACTIVE"] });
      return fetch(input as string, init);
    }) as typeof fetch;
    const { c, id, renterKey } = await activeComposite(wrapped);
    mode = "hang";
    const t0 = Date.now();
    const a = CompositionResponse.parse((await getComposition(c.url, id, { "X-Renter-Key": renterKey })).body);
    assert.ok(Date.now() - t0 < 5_000, "bounded by the per-request timeout");
    const ls = a.root.children.find((n) => n.role === "livestream")!;
    assert.equal(ls.reason, "DOWNSTREAM_TIMEOUT");
    assert.equal(ls.rentalStatus, "UNKNOWN");
    mode = "junk";
    const b = CompositionResponse.parse((await getComposition(c.url, id, { "X-Renter-Key": renterKey })).body);
    const lj = b.root.children.find((n) => n.role === "livestream")!;
    assert.equal(lj.reason, "INVALID_RESPONSE");
    assert.equal(lj.rentalStatus, "UNKNOWN");
    assert.equal(b.root.completeness, "PARTIAL");
  });

  test("V2: refund stages are distinct — REFUND_DUE (owed) / REFUND_PENDING (submitted) / REFUNDED (verified)", async () => {
    const failingLivestream = (async (input: unknown, init?: RequestInit) => {
      const url = urlOf(input);
      const paid = !!(init?.headers as Record<string, string> | undefined)?.["PAYMENT-SIGNATURE"];
      if (url.startsWith(prims.livestream.url) && url.endsWith("/activate") && !paid) return new Response("x", { status: 503 });
      return fetch(input as string, init);
    }) as typeof fetch;
    const run = async (refunds: MockRefunds | undefined) => {
      const c = await w.composite("event-production", comps(), { ...(refunds ? { refunds } : {}), fetchImpl: failingLivestream });
      const r = await c.rent();
      const id = r.body.rentalId as string;
      w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
      for (let i = 0; i < 3; i++) await c.p.reconciler.runOnce();
      const g = await getComposition(c.url, id, { "X-Renter-Key": r.renterKey });
      assert.equal(g.status, 200, JSON.stringify(g.body));
      return { state: c.p.store.get(id)!.rec.state, v: CompositionResponse.parse(g.body) };
    };
    const owed = await run(undefined); // manual refund settlement: owed, never sent
    assert.equal(owed.v.refund?.status, "owed");
    assert.equal(owed.v.refund?.evidenceRecorded, false);
    assert.ok(owed.v.refund?.amount, "the owed amount is the customer's own price");
    const pending = await run(new MockRefunds()); // sent, verify() unknown
    assert.equal(pending.state, "REFUND_PENDING");
    assert.equal(pending.v.refund?.status, "submitted");
    assert.equal(pending.v.refund?.evidenceRecorded, false);
    const done = new MockRefunds();
    done.evidence = "confirmed";
    const refunded = await run(done);
    assert.equal(refunded.state, "REFUNDED");
    assert.equal(refunded.v.refund?.status, "refunded");
    assert.equal(refunded.v.refund?.evidenceRecorded, true);
    assert.equal(refunded.v.refund?.amount, null, "nothing owed after a verified refund");
    for (const x of [owed, pending, refunded]) assert.notEqual(x.v.root.rentalStatus, "ACTIVE");
  });
});
