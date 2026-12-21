// Acceptance tests over real MCP stdio: the spawned entry point talks to a real provider.
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { call, type Provider, sha256, sharedCatalog, startHttp, startLossyProxy, startMcp, startProvider, tempHome } from "./helpers.ts";

let p: Provider;
before(async () => {
  p = await startProvider();
});
after(() => p.close());

/** Task 010.1: PAYG_PAYMENT_MODE is required; mock mode needs a loopback device URL for reserve (never contacted here). */
const MOCK = { PAYG_PAYMENT_MODE: "mock" } as const;
const RESERVE = { ...MOCK, PAYG_MCP_CAPABILITY: "reserve", PAYG_DEVICE_URL: "http://127.0.0.1:9" } as const;
/** The payer of a mock-mode MCP process: its ephemeral key's address, announced in mcp.started. */
const payerOf = (stderr: string) => JSON.parse(stderr.split("\n").find((l) => l.includes('"event":"mcp.started"')) ?? "{}").payer;

const secretsOf = (home: string) => JSON.parse(readFileSync(join(home, "secrets.json"), "utf8"));

describe("MCP stdio", () => {
  test("read-only (default): initialization, tool discovery, listing and retrieval; reservation rejected", async () => {
    const home = tempHome();
    const m = await startMcp({ ...MOCK, PAYG_PROVIDER_URL: p.url, PAYG_RENTAL_HOME: home });
    try {
      assert.equal(m.client.getServerVersion()?.name, "payg-rental");
      const tools = (await m.client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(tools, [
        "get_composition",
        "get_payment_evidence",
        "get_policy",
        "get_rental",
        "get_resource",
        "list_rentals",
        "list_resources",
      ]);

      const list = await call(m, "list_resources");
      assert.equal(list.env.ok, true);
      assert.deepEqual(
        list.env.data.map((r: any) => [r.resourceId, r.available]),
        [["dev-scope-01", true]],
      );
      assert.equal((await call(m, "list_resources", { type: "nope" })).env.data.length, 0);

      const one = await call(m, "get_resource", { resourceId: "dev-scope-01" });
      assert.equal(one.env.data.refundPolicy, "none");
      assert.deepEqual(one.env.data.pricing, [{ durationSec: 300, amount: "50000" }]);
      const missing = await call(m, "get_resource", { resourceId: "nope" });
      assert.deepEqual([missing.isError, missing.env.code], [true, "NOT_FOUND"]);

      // reserve_resource is not offered and cannot be called
      let rejected = false;
      try {
        const r = await call(m, "reserve_resource", { requestId: "req-readonly-1", resourceId: "dev-scope-01", durationSec: 300 });
        rejected = r.isError;
      } catch {
        rejected = true;
      }
      assert.equal(rejected, true);
      assert.equal(p.rentalCount(), 0);

      const noCred = await call(m, "get_rental", { rentalId: "rnt_unknown" });
      assert.deepEqual([noCred.isError, noCred.env.code], [true, "NO_CREDENTIAL"]);
    } finally {
      await m.close();
    }
  });

  test("reserve mode: reservation, authenticated get_rental, secrets file permissions, no credential leakage", async () => {
    const home = tempHome();
    const m = await startMcp({
      PAYG_PROVIDER_URL: p.url,
      PAYG_RENTAL_HOME: home,
      ...RESERVE,
    });
    const texts: string[] = [];
    try {
      const tools = (await m.client.listTools()).tools.map((t) => t.name).sort();
      // Task 010.1: mock mode wires the complete lifecycle into the real binary.
      assert.deepEqual(tools, [
        "activate_rental",
        "get_composition",
        "get_payment_evidence",
        "get_policy",
        "get_rental",
        "get_resource",
        "list_rentals",
        "list_resources",
        "operate_device",
        "release_rental",
        "reserve_resource",
      ]);

      const r = await call(m, "reserve_resource", { requestId: "req-stdio-0001", resourceId: "dev-scope-01", durationSec: 300 });
      texts.push(r.text);
      assert.equal(r.env.ok, true, r.text);
      assert.equal(r.env.data.state, "HELD");
      assert.equal(r.env.data.replayed, false);
      const rentalId = r.env.data.rentalId;

      const g = await call(m, "get_rental", { rentalId });
      texts.push(g.text);
      assert.equal(g.env.ok, true, g.text);
      assert.equal(g.env.data.rentalId, rentalId);
      assert.equal(g.env.data.payer, payerOf(m.stderr())); // the ephemeral mock key's address

      // occupied: a second reservation is refused by the provider, with a sanitized error
      const again = await call(m, "reserve_resource", { requestId: "req-stdio-0002", resourceId: "dev-scope-01", durationSec: 300 });
      texts.push(again.text);
      assert.equal(again.env.code, "OCCUPIED");

      // on disk: dir 0700, file 0600; server stored only the hash of the stored key
      assert.equal(statSync(home).mode & 0o777, 0o700);
      assert.equal(statSync(join(home, "secrets.json")).mode & 0o777, 0o600);
      const s = secretsOf(home);
      const rec = s.reservations.find((x: any) => x.result?.rentalId === rentalId);
      assert.equal(rec.status, "reserved");
      const row = p.h.db.prepare("SELECT renter_key_hash, agent_ref FROM rentals WHERE rental_id = ?").get(rentalId) as any;
      assert.equal(row.renter_key_hash, sha256(rec.renterKey));
      assert.equal(row.agent_ref, s.agentRef);

      for (const k of s.reservations.map((x: any) => x.renterKey)) {
        for (const t of [...texts, m.stderr(), p.h.log.lines.join("\n")]) assert.ok(!t.includes(k), "renterKey leaked");
      }
    } finally {
      await m.close();
    }
  });

  test("lost response + process restart: recovery with the original request and credentials", async () => {
    const prov = await startProvider();
    const proxy = await startLossyProxy(prov.url);
    const home = tempHome();
    const env = { PAYG_RENTAL_HOME: home, ...RESERVE, PAYG_HTTP_TIMEOUT_MS: "3000" };
    try {
      // 1st process: the provider commits the reservation but the response is lost
      const m1 = await startMcp({ ...env, PAYG_PROVIDER_URL: proxy.url });
      const lost = await call(m1, "reserve_resource", { requestId: "req-restart-01", resourceId: "dev-scope-01", durationSec: 300 });
      assert.equal(lost.env.code, "RESERVATION_PENDING");
      assert.equal(lost.env.retryable, true);
      const stderr1 = m1.stderr();
      await m1.close(); // process ends
      assert.equal(prov.rentalCount(), 1);
      const before = secretsOf(home).reservations;
      assert.equal(before.length, 1);
      assert.equal(before[0].status, "pending");

      // 2nd process: startup recovery resends the same request; the next call returns it
      proxy.state.dropReserve = false;
      const m2 = await startMcp({ ...env, PAYG_PROVIDER_URL: proxy.url });
      const r = await call(m2, "reserve_resource", { requestId: "req-restart-01", resourceId: "dev-scope-01", durationSec: 300 });
      assert.equal(r.env.ok, true, r.text);
      assert.equal(r.env.data.replayed, true);
      const rentalId = r.env.data.rentalId;
      assert.equal(prov.rentalCount(), 1); // no second reservation

      // exactly the same credentials and request every time; never regenerated
      const after = secretsOf(home).reservations;
      assert.equal(after.length, 1);
      assert.deepEqual(
        [after[0].renterKey, after[0].idempotencyKey, after[0].agentRef],
        [before[0].renterKey, before[0].idempotencyKey, before[0].agentRef],
      );
      assert.ok(proxy.state.reserveSeen.length >= 2);
      for (const seen of proxy.state.reserveSeen) {
        assert.equal(seen.renterKey, before[0].renterKey);
        assert.equal(seen.agentRef, before[0].agentRef);
        assert.equal(seen.body, proxy.state.reserveSeen[0].body);
      }

      const g = await call(m2, "get_rental", { rentalId });
      assert.equal(g.env.data.state, "HELD");
      const key = before[0].renterKey;
      for (const t of [lost.text, r.text, g.text, stderr1, m2.stderr()]) assert.ok(!t.includes(key), "renterKey leaked");
      await m2.close();
    } finally {
      await proxy.close();
      await prov.close();
    }
  });

  // Task 010.1: each mock-mode process has its own ephemeral key (a different payer after the
  // restart); the retry is still recognized by its caller arguments and replayed.
  test("MCP response lost after local completion, then restart and exact retry: one reservation (non-exclusive)", async () => {
    const prov = await startProvider({ catalog: sharedCatalog });
    const home = tempHome();
    const env = { PAYG_PROVIDER_URL: prov.url, PAYG_RENTAL_HOME: home, ...RESERVE };
    try {
      const m1 = await startMcp(env);
      const first = await call(m1, "reserve_resource", { requestId: "req-shared-001", resourceId: "lic-seat-01", durationSec: 300 });
      assert.equal(first.env.ok, true, first.text);
      const payer1 = payerOf(m1.stderr());
      await m1.close(); // the caller never saw this answer
      const m2 = await startMcp(env);
      const again = await call(m2, "reserve_resource", { requestId: "req-shared-001", resourceId: "lic-seat-01", durationSec: 300 });
      assert.notEqual(payerOf(m2.stderr()), payer1);
      assert.equal(again.env.data.rentalId, first.env.data.rentalId, again.text);
      assert.equal(again.env.data.replayed, true);
      assert.equal(prov.rentalCount(), 1);
      const conflict = await call(m2, "reserve_resource", { requestId: "req-shared-001", resourceId: "lic-seat-01", durationSec: 600 });
      assert.equal(conflict.env.code, "CONFLICT");
      assert.equal(prov.rentalCount(), 1);
      await m2.close();
    } finally {
      await prov.close();
    }
  });

  test("a secrets home bound to provider A refuses to start against provider B; B receives nothing", async () => {
    const prov = await startProvider();
    const proxy = await startLossyProxy(prov.url);
    const hitsB: string[] = [];
    const b = await startHttp((req, res) => {
      hitsB.push(`${req.method} ${req.url}`);
      res.writeHead(500);
      res.end();
    });
    const home = tempHome();
    const env = { PAYG_RENTAL_HOME: home, ...RESERVE };
    try {
      const m1 = await startMcp({ ...env, PAYG_PROVIDER_URL: proxy.url });
      assert.equal(
        (await call(m1, "reserve_resource", { requestId: "req-bind-0001", resourceId: "dev-scope-01", durationSec: 300 })).env.code,
        "RESERVATION_PENDING",
      );
      await m1.close(); // a pending record (with credentials) remains
      await assert.rejects(startMcp({ ...env, PAYG_PROVIDER_URL: b.url })); // exits before serving
      assert.deepEqual(hitsB, []); // no recovery, no authenticated request
    } finally {
      await b.close();
      await proxy.close();
      await prov.close();
    }
  });

  test("invalid configuration: plain http to a non-loopback host is refused at startup", async () => {
    await assert.rejects(startMcp({ ...MOCK, PAYG_PROVIDER_URL: "http://provider.example.com", PAYG_RENTAL_HOME: tempHome() }));
  });
});
