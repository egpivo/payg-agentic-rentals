// Readiness for depth two (Task 007.4 preview): the SAME Composite Provider implementation rents
// another Composite Provider through the ordinary protocol. Configuration only: the outer
// composite's component is the inner composite's URL + resourceId. Mock payments only.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { type Composite, type Primitive, World } from "./world.ts";

let w: World;
let p: Record<"venue" | "av" | "livestream" | "ads", Primitive>;
let inner: Composite;

beforeEach(async () => {
  w = await new World().init();
  p = {
    venue: await w.primitive("venue"),
    av: await w.primitive("av"),
    livestream: await w.primitive("livestream"),
    ads: await w.primitive("ads"),
  };
  inner = await w.composite(
    "event-production",
    Object.fromEntries((["venue", "av", "livestream"] as const).map((r) => [r, { url: p[r].url, deviceUrl: p[r].deviceUrl }])),
  );
});
afterEach(() => w.close());

test("depth two: composite of a composite — reserve, pay, recursive acquisition, nested windows, two-level forwarding, release to primitives", async () => {
  const outer = await w.composite("media-campaign", {
    event: { url: inner.url, deviceUrl: inner.deviceUrl },
    ads: { url: p.ads.url, deviceUrl: p.ads.deviceUrl },
  });
  const res = (await (await fetch(`${outer.url}/resources/${outer.resourceId}`)).json()) as any;
  assert.equal(res.depth, 2);
  assert.equal(res.leaves, 4);
  assert.deepEqual(res.compositionPath, [
    outer.p.catalog.get(outer.resourceId)!.manifest.providerId,
    inner.p.catalog.get(inner.resourceId)!.manifest.providerId,
  ]);

  const r = await outer.rent();
  assert.equal(r.res.status, 201, JSON.stringify(r.body));
  assert.equal(r.act!.res.status, 200, JSON.stringify(r.act!.body));
  const token = r.act!.body.accessToken as string;
  // Every leaf paid exactly once; each composite paid once by its own customer.
  for (const k of ["venue", "av", "livestream", "ads"] as const) assert.equal(p[k].facilitator.settleCalls.length, 1, k);
  assert.equal(inner.facilitator.settleCalls.length, 1, "inner composite paid once (by the outer composite)");
  assert.equal(outer.facilitator.settleCalls.length, 1);

  // Nested windows: outer ⊂ inner ⊂ primitives.
  const innerLink = outer.p.store.get(r.body.rentalId)!.links.find((x) => x.role === "event")!;
  const innerView = await inner.view(innerLink.componentRentalId!, innerLink.renterKey);
  assert.equal(innerView.state, "ACTIVE");
  assert.ok(r.act!.body.rental.exclusiveUntil <= innerView.exclusiveUntil - outer.cfg.composition.skewSec);
  const innerLinks = inner.p.store.get(innerLink.componentRentalId!)!.links;
  for (const l of innerLinks) {
    const v = await p[l.role as "venue"].view(l.componentRentalId!, l.renterKey);
    assert.ok(innerView.exclusiveUntil <= v.exclusiveUntil - inner.cfg.composition.skewSec, l.role);
  }

  // Forwarding across both levels.
  const o = await outer.operate(token, "event/venue/unlock");
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.body.result.component, "venue");
  assert.equal(p.venue.ops.at(-1)!.op, "unlock");
  assert.equal((await outer.operate(token, "ads/publish")).status, 200);

  // Release propagates through the inner composite down to every primitive.
  const rel = await outer.release(r.body.rentalId, r.renterKey);
  assert.equal(rel.status, 200);
  assert.ok(rel.body.backing.every((b: any) => b.state === "done"));
  assert.equal((await inner.view(innerLink.componentRentalId!, innerLink.renterKey)).state, "ENDED");
  for (const l of innerLinks) assert.equal((await p[l.role as "venue"].view(l.componentRentalId!, l.renterKey)).state, "ENDED", l.role);
});

test("depth limit: a third level is rejected at discovery (DEPTH_EXCEEDED), even when resale is allowed", async () => {
  const outer = await w.composite(
    "media-campaign",
    { event: { url: inner.url, deviceUrl: inner.deviceUrl }, ads: { url: p.ads.url, deviceUrl: p.ads.deviceUrl } },
    { resourceOverrides: { resaleAllowed: true } },
  );
  const level3 = (raw: any) => ({
    ...raw,
    providerId: "level-three",
    payTo: "IVLEKTSUKBJE6RCFLBAU2UCMIVCVMRKOKRIFET2EIVMECTKQJRCWSTYIRY",
    resources: [
      {
        ...raw.resources[0],
        resourceId: "level-three-01",
        durationSec: 120,
        holdSec: 10,
        components: [{ ...raw.resources[0].components[0], resourceId: "campaign-01", durationSec: 180 }],
      },
    ],
  });
  await assert.rejects(
    w.composite("media-campaign", { event: { url: outer.url, deviceUrl: outer.deviceUrl } }, { patch: level3 }),
    /DEPTH_EXCEEDED/,
  );
});
