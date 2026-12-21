// Task 007.2 (Gate C2): three independent provider instances of the same code, differing only
// in configuration. Real HTTP servers on loopback (ephemeral ports), mock facilitator/chain/algod,
// no live network, no sleeps.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { serve } from "@hono/node-server";
import { isValidAlgorandAddress } from "@x402/avm";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { createDeviceApp } from "../../device-sim/src/app.ts";
import {
  assertNoInstanceConflicts,
  deviceSpecsOf,
  findInstanceConflicts,
  loadProviderConfig,
  type ProviderInstance,
  parseProviderConfig,
} from "../src/provider-config.ts";
import { createProviderInstance } from "../src/provider-instance.ts";
import { silentLogger } from "../src/util.ts";
import {
  axferOf,
  FakeClock,
  json,
  MockChain,
  MockFacilitator,
  newKey,
  newRenterKey,
  privateTempDir,
  signFor,
  startMockAlgod,
} from "./helpers.ts";

const REPO = resolve(import.meta.dirname, "../../..");
const EXAMPLES = ["venue", "av", "livestream"].map((n) => join(REPO, "config/providers", `${n}.example.json`));
const SECRETS: NodeJS.ProcessEnv = {
  VENUE_PROVIDER_INTROSPECT_SECRET: "test-only-venue-secret-0001",
  AV_PROVIDER_INTROSPECT_SECRET: "test-only-av-secret-00000002",
  LIVESTREAM_PROVIDER_INTROSPECT_SECRET: "test-only-livestream-secret-3",
};

/** Example configs with DB paths moved into a private temp dir. */
function exampleInstances(dir = privateTempDir("payg-c2-")): ProviderInstance[] {
  return EXAMPLES.map((f) => {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    return parseProviderConfig({ ...raw, dbPath: join(dir, `${raw.providerId}.sqlite`) }, SECRETS, f);
  });
}

async function listen(fetchFn: (r: Request) => Response | Promise<Response>) {
  const server = serve({ fetch: fetchFn, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

/** Start one instance: rental server + its device simulator, each a real HTTP server. */
async function startInstance(cfg: ProviderInstance, clock: FakeClock, deviceSecret = cfg.introspectSecret, deviceTarget?: string) {
  const facilitator = new MockFacilitator();
  const chain = new MockChain();
  facilitator.onSuccess = (p, txId) => {
    const a = axferOf(p);
    chain.results.set(txId, { status: "found", tx: { txId, confirmedRound: ++chain.round, roundTime: clock.t, ...a } });
  };
  const inst = createProviderInstance(cfg, {
    facilitator,
    chain,
    clock: clock.now,
    log: silentLogger,
    settlementMode: "mock",
    chainConfirm: { attempts: 2, delayMs: 0 },
  });
  const server = await listen(inst.app.fetch);
  const device = createDeviceApp({
    rentalServerUrl: deviceTarget ?? server.url,
    introspectSecret: deviceSecret,
    devices: deviceSpecsOf(cfg),
  });
  const dev = await listen(device.fetch);
  return {
    cfg,
    inst,
    facilitator,
    url: server.url,
    deviceUrl: dev.url,
    close: () => {
      server.close();
      dev.close();
      inst.db.close();
    },
  };
}
type Running = Awaited<ReturnType<typeof startInstance>>;

async function rentAndActivate(p: Running, resourceId: string, algodUrl: string) {
  const who = newKey();
  const renterKey = newRenterKey();
  const durationSec = p.cfg.catalog.find((r) => r.resourceId === resourceId)!.pricing[0].durationSec;
  const res = await fetch(
    `${p.url}/rentals`,
    json({ resourceId, durationSec, payer: who.address, idempotencyKey: `c2-${Math.random()}` }, { "X-Renter-Key": renterKey }),
  );
  assert.equal(res.status, 201, `${p.cfg.providerId} reserve`);
  const { rentalId } = (await res.json()) as any;
  const key = { "X-Renter-Key": renterKey };
  const r402 = await fetch(`${p.url}/rentals/${rentalId}/activate`, { method: "POST", headers: key });
  assert.equal(r402.status, 402);
  const quotedPayTo = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED") as string).accepts[0].payTo;
  const s = await signFor(r402, who.keyB64, algodUrl);
  const act = await fetch(`${p.url}/rentals/${rentalId}/activate`, { method: "POST", headers: { ...key, "PAYMENT-SIGNATURE": s.header } });
  const body = (await act.json()) as any;
  assert.equal(act.status, 200, JSON.stringify(body));
  return { rentalId, key, quotedPayTo, accessToken: body.accessToken as string, receiver: axferOf(s.payload).receiver };
}

const operate = (deviceUrl: string, resourceId: string, token: string, operation: string) =>
  fetch(`${deviceUrl}/device/${resourceId}/operations`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ operation }),
  });

describe("provider instance configuration (Task 007.2)", () => {
  test("example configs validate, use valid placeholder TestNet addresses and do not conflict", () => {
    const xs = EXAMPLES.map((f) => loadProviderConfig(f, SECRETS));
    assert.equal(xs.length, 3);
    for (const x of xs) assert.ok(isValidAlgorandAddress(x.payTo));
    assert.deepEqual(findInstanceConflicts(xs), []);
    // Same resourceId deliberately appears in two catalogues.
    assert.ok(xs[0].catalog.some((r) => r.resourceId === "room-01") && xs[1].catalog.some((r) => r.resourceId === "room-01"));
  });

  test("invalid configs are rejected (missing secret, bad payTo, duplicate resource, unknown key, bad amount)", () => {
    const base = JSON.parse(readFileSync(EXAMPLES[0], "utf8"));
    assert.throws(() => parseProviderConfig(base, {}), /VENUE_PROVIDER_INTROSPECT_SECRET/);
    assert.throws(() => parseProviderConfig(base, { VENUE_PROVIDER_INTROSPECT_SECRET: "short" }), /at least 16/);
    assert.throws(() => parseProviderConfig({ ...base, payTo: "NOT-AN-ADDRESS" }, SECRETS), /payTo/);
    assert.throws(() => parseProviderConfig({ ...base, catalog: [base.catalog[0], base.catalog[0]] }, SECRETS), /duplicate resourceId/);
    assert.throws(() => parseProviderConfig({ ...base, secret: "inline" }, SECRETS), /invalid provider config/);
    const badPrice = structuredClone(base);
    badPrice.catalog[0].pricing[0].amount = "0.04";
    assert.throws(() => parseProviderConfig(badPrice, SECRETS), /amount/);
  });

  test("checker refuses shared DB path, payTo, port, device port, credentials and providerId", () => {
    const [a, b, c] = exampleInstances();
    const cases: [string, ProviderInstance, RegExp][] = [
      ["db", { ...b, dbPath: a.dbPath }, /dbPath shared/],
      ["payTo", { ...b, payTo: a.payTo }, /payTo shared/],
      ["port", { ...b, port: a.port }, /port shared/],
      ["device port vs server port", { ...b, device: { port: a.port } }, /port shared/],
      ["secret value", { ...b, introspectSecret: a.introspectSecret }, /introspectSecret shared/],
      ["secret env", { ...b, introspectSecretEnv: a.introspectSecretEnv }, /introspectSecretEnv shared/],
      ["providerId", { ...b, providerId: a.providerId }, /providerId shared/],
    ];
    for (const [name, b2, re] of cases) {
      assert.throws(() => assertNoInstanceConflicts([a, b2, c]), re, name);
      // The secret value itself is never echoed in the error.
      assert.ok(!findInstanceConflicts([a, b2, c]).join(" ").includes(a.introspectSecret), name);
    }
    assert.doesNotThrow(() => assertNoInstanceConflicts([a, b, c]));
  });

  test("check-instances CLI: exit 0 for the examples, exit 1 (no secrets printed) when two share a DB", () => {
    const run = (files: string[]) =>
      spawnSync(
        process.execPath,
        ["--no-warnings=ExperimentalWarning", "--import", "tsx", join(REPO, "apps/rental-server/src/check-instances.ts"), ...files],
        {
          env: { PATH: process.env.PATH, ...SECRETS },
          encoding: "utf8",
        },
      );
    const ok = run(EXAMPLES);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).instances.length, 3);
    const dir = privateTempDir("payg-c2cli-");
    const dup = join(dir, "dup.json");
    const raw = JSON.parse(readFileSync(EXAMPLES[1], "utf8"));
    writeFileSync(dup, JSON.stringify({ ...raw, dbPath: resolve(REPO, "data/venue-provider.sqlite") }));
    const bad = run([EXAMPLES[0], dup]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /dbPath shared/);
    for (const s of Object.values(SECRETS)) assert.ok(!`${bad.stdout}${bad.stderr}${ok.stdout}`.includes(s as string));
  });
});

describe("three provider instances running concurrently (Gate C2)", () => {
  let algod: Awaited<ReturnType<typeof startMockAlgod>>;
  let ps: Running[];
  const clock = new FakeClock();
  before(async () => {
    algod = await startMockAlgod();
    const cfgs = exampleInstances();
    assertNoInstanceConflicts(cfgs);
    ps = await Promise.all(cfgs.map((c) => startInstance(c, clock)));
  });
  after(() => {
    for (const p of ps) p.close();
    algod.close();
  });
  const [VENUE, AV, LIVE] = [0, 1, 2];

  test("each instance serves only its own catalogue, priced and paid to its own payTo", async () => {
    const lists = await Promise.all(ps.map(async (p) => (await (await fetch(`${p.url}/resources`)).json()) as any));
    lists.forEach((l, i) => {
      const items = (l.resources ?? l) as any[];
      assert.deepEqual(items.map((r) => r.resourceId).sort(), ps[i].cfg.catalog.map((r) => r.resourceId).sort());
      for (const r of items) assert.equal(r.payTo, ps[i].cfg.payTo);
    });
    assert.equal((await fetch(`${ps[VENUE].url}/resources/stream-slot-01`)).status, 404);
  });

  test("same resourceId on two providers: concurrent rentals both succeed; 402 payTo is each provider's own", async () => {
    const [v, a, l] = await Promise.all([
      rentAndActivate(ps[VENUE], "room-01", algod.url),
      rentAndActivate(ps[AV], "room-01", algod.url),
      rentAndActivate(ps[LIVE], "stream-slot-01", algod.url),
    ]);
    assert.equal(v.quotedPayTo, ps[VENUE].cfg.payTo);
    assert.equal(a.quotedPayTo, ps[AV].cfg.payTo);
    assert.equal(l.quotedPayTo, ps[LIVE].cfg.payTo);
    assert.equal(v.receiver, ps[VENUE].cfg.payTo);
    assert.equal(a.receiver, ps[AV].cfg.payTo);
    // Each provider's facilitator saw only its own payment.
    assert.equal(ps[VENUE].facilitator.settleCalls.length, 1);
    assert.equal(ps[AV].facilitator.settleCalls.length, 1);
    assert.equal(ps[LIVE].facilitator.settleCalls.length, 1);
    // Operations work on the provider's own device.
    assert.equal((await operate(ps[VENUE].deviceUrl, "room-01", v.accessToken, "unlock")).status, 200);
    assert.equal((await operate(ps[AV].deviceUrl, "room-01", a.accessToken, "power_on")).status, 200);
    assert.equal((await operate(ps[LIVE].deviceUrl, "stream-slot-01", l.accessToken, "start_stream")).status, 200);
  });

  test("rentals, holds and access tokens of provider A are rejected by provider B", async () => {
    clock.advance(3600); // earlier exclusive rentals have expired
    const v = await rentAndActivate(ps[VENUE], "room-01", algod.url);
    // Rental view / release / renewal at the other provider: unknown there.
    for (const path of [`/rentals/${v.rentalId}`]) assert.equal((await fetch(`${ps[AV].url}${path}`, { headers: v.key })).status, 404);
    assert.equal((await fetch(`${ps[AV].url}/rentals/${v.rentalId}/release`, { method: "POST", headers: v.key })).status, 404);
    assert.equal(
      (await fetch(`${ps[AV].url}/rentals/${v.rentalId}/renewals`, json({ durationSec: 300, idempotencyKey: "x" }, v.key))).status,
      404,
    );
    // A hold (reserved, unpaid) at venue cannot be activated at AV.
    const renterKey = newRenterKey();
    const hold = await fetch(
      `${ps[VENUE].url}/rentals`,
      json(
        { resourceId: "room-01", durationSec: 300, payer: newKey().address, idempotencyKey: `hold-${Math.random()}` },
        { "X-Renter-Key": renterKey },
      ),
    );
    const holdId = ((await hold.json()) as any).rentalId;
    assert.equal(
      (await fetch(`${ps[AV].url}/rentals/${holdId}/activate`, { method: "POST", headers: { "X-Renter-Key": renterKey } })).status,
      404,
    );
    // Venue's access token for room-01 at AV's room-01 device: unknown token there.
    const cross = await operate(ps[AV].deviceUrl, "room-01", v.accessToken, "power_on");
    assert.equal(cross.status, 403);
    assert.equal(((await cross.json()) as any).error, "RENTAL_NOT_ACTIVE");
    const intro = await fetch(`${ps[AV].url}/internal/introspect`, {
      ...json({ token: v.accessToken, resourceId: "room-01" }, { "X-Introspect-Secret": ps[AV].cfg.introspectSecret }),
    });
    assert.deepEqual(await intro.json(), { active: false, reason: "unknown_token" });
    // Still valid at its own provider.
    assert.equal((await operate(ps[VENUE].deviceUrl, "room-01", v.accessToken, "unlock")).status, 200);
  });

  test("one provider's credentials cannot operate another provider's device", async () => {
    clock.advance(3600);
    const v = await rentAndActivate(ps[VENUE], "room-01", algod.url);
    // Venue's introspection secret is refused by AV's server.
    const r = await fetch(
      `${ps[AV].url}/internal/introspect`,
      json({ token: v.accessToken, resourceId: "room-01" }, { "X-Introspect-Secret": ps[VENUE].cfg.introspectSecret }),
    );
    assert.equal(r.status, 401);
    // A device holding venue's secret but pointed at AV's server fails closed, even with a valid venue token.
    const rogue = await startInstance(
      { ...ps[AV].cfg, dbPath: join(privateTempDir("payg-c2r-"), "r.sqlite") },
      clock,
      ps[VENUE].cfg.introspectSecret,
      ps[AV].url,
    );
    try {
      assert.equal((await operate(rogue.deviceUrl, "room-01", v.accessToken, "power_on")).status, 503);
    } finally {
      rogue.close();
    }
  });

  test("each instance has its own SQLite file holding only its own rentals", () => {
    const paths = ps.map((p) => p.cfg.dbPath);
    assert.equal(new Set(paths).size, 3);
    const idsPer = paths.map((f) => {
      assert.ok(existsSync(f));
      const db = new DatabaseSync(f, { readOnly: true });
      try {
        return (db.prepare("SELECT rental_id FROM rentals").all() as { rental_id: string }[]).map((r) => r.rental_id);
      } finally {
        db.close();
      }
    });
    for (const ids of idsPer) assert.ok(ids.length > 0);
    const all = idsPer.flat();
    assert.equal(new Set(all).size, all.length, "no rental row appears in two provider DBs");
    // payment_events in each DB are addressed to that provider only.
    paths.forEach((f, i) => {
      const db = new DatabaseSync(f, { readOnly: true });
      try {
        const payTos = (db.prepare("SELECT DISTINCT pay_to FROM payment_events").all() as { pay_to: string }[]).map((r) => r.pay_to);
        assert.deepEqual(payTos, [ps[i].cfg.payTo]);
      } finally {
        db.close();
      }
    });
  });
});
