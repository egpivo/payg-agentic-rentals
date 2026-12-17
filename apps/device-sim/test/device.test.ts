// Device simulator wired to an in-process rental server: live introspection on every call.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { activeRental, INTROSPECT_SECRET, makeHarness, startMockAlgod } from "../../rental-server/test/helpers.ts";
import { createDeviceApp, DEFAULT_DEVICES, simulate } from "../src/app.ts";

let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  algod = await startMockAlgod();
});
after(() => algod.close());

function wire(secret = INTROSPECT_SECRET) {
  const h = makeHarness();
  const logs: string[] = [];
  let introspections = 0;
  const device = createDeviceApp({
    rentalServerUrl: "http://provider.test",
    introspectSecret: secret,
    devices: [...DEFAULT_DEVICES, { resourceId: "dev-scope-02", model: "X", firmware: "1", operations: ["measure"] }],
    fetchImpl: ((input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/internal/introspect")) introspections++;
      return h.app.fetch(new Request(input, init));
    }) as typeof fetch,
    log: (e, f) => logs.push(JSON.stringify({ e, ...f })),
  });
  const op = (token: string | null, operation = "measure", resourceId = "dev-scope-01") =>
    device.request(`http://device.test/device/${resourceId}/operations`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ operation }),
    });
  return { h, device, op, logs, count: () => introspections };
}

describe("device-sim", () => {
  test("operations succeed for the renter, deterministically, with live introspection each call", async () => {
    const w = wire();
    const r = await activeRental(w.h, algod.url);
    const a = (await (await w.op(r.accessToken)).json()) as any;
    const b = (await (await w.op(r.accessToken, "self_test")).json()) as any;
    assert.equal(a.sequence, 1);
    assert.deepEqual(a.result, simulate("measure", r.rentalId, 1));
    assert.equal(b.sequence, 2);
    assert.equal(b.result.status, "pass");
    assert.equal(w.count(), 2);
  });

  test("401 without token, 403 with a wrong token, 403 WRONG_RESOURCE, 422 unknown op", async () => {
    const w = wire();
    const r = await activeRental(w.h, algod.url);
    assert.equal((await w.op(null)).status, 401);
    const bad = await w.op("at_forged");
    assert.equal(bad.status, 403);
    assert.equal(((await bad.json()) as any).error, "RENTAL_NOT_ACTIVE");
    const wrong = await w.op(r.accessToken, "measure", "dev-scope-02");
    assert.equal(wrong.status, 403);
    assert.equal(((await wrong.json()) as any).error, "WRONG_RESOURCE");
    assert.equal((await w.op(r.accessToken, "explode")).status, 422);
  });

  test("release and expiry take effect on the very next operation (no caching)", async () => {
    const w = wire();
    const r = await activeRental(w.h, algod.url);
    assert.equal((await w.op(r.accessToken)).status, 200);
    await w.h.request(`/rentals/${r.rentalId}/release`, { method: "POST", headers: r.key });
    assert.equal((await w.op(r.accessToken)).status, 403);

    const w2 = wire();
    const r2 = await activeRental(w2.h, algod.url);
    assert.equal((await w2.op(r2.accessToken)).status, 200);
    w2.h.clock.advance(300);
    assert.equal((await w2.op(r2.accessToken)).status, 403);
  });

  test("introspection failure fails closed (503), wrong device secret never grants", async () => {
    const w = wire("wrong-secret-wrong-secret");
    const r = await activeRental(w.h, algod.url);
    assert.equal((await w.op(r.accessToken)).status, 503);
  });

  test("status never reveals the renter; tokens never logged", async () => {
    const w = wire();
    const r = await activeRental(w.h, algod.url);
    await w.op(r.accessToken);
    const st = (await (await w.device.request("http://device.test/device/dev-scope-01/status")).json()) as any;
    assert.equal(st.busy, true);
    assert.ok(!JSON.stringify(st).includes(r.who.address));
    assert.ok(!w.logs.join("\n").includes(r.accessToken));
  });
});
