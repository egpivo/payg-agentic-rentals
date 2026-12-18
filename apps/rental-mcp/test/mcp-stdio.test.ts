// Acceptance tests over real MCP stdio: the spawned entry point talks to a real provider.
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { call, PAYER, type Provider, sha256, startLossyProxy, startMcp, startProvider, tempHome } from "./helpers.ts";

let p: Provider;
before(async () => {
  p = await startProvider();
});
after(() => p.close());

const secretsOf = (home: string) => JSON.parse(readFileSync(join(home, "secrets.json"), "utf8"));

describe("MCP stdio", () => {
  test("read-only (default): initialization, tool discovery, listing and retrieval; reservation rejected", async () => {
    const home = tempHome();
    const m = await startMcp({ PAYG_PROVIDER_URL: p.url, PAYG_RENTAL_HOME: home });
    try {
      assert.equal(m.client.getServerVersion()?.name, "payg-rental");
      const tools = (await m.client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(tools, ["get_rental", "get_resource", "list_resources"]);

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
        const r = await call(m, "reserve_resource", { resourceId: "dev-scope-01", durationSec: 300 });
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
      PAYG_MCP_CAPABILITY: "reserve",
      PAYG_PAYER_ADDRESS: PAYER,
    });
    const texts: string[] = [];
    try {
      const tools = (await m.client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(tools, ["get_rental", "get_resource", "list_resources", "reserve_resource"]);

      const r = await call(m, "reserve_resource", { resourceId: "dev-scope-01", durationSec: 300 });
      texts.push(r.text);
      assert.equal(r.env.ok, true, r.text);
      assert.equal(r.env.data.state, "HELD");
      assert.equal(r.env.data.recovered, false);
      const rentalId = r.env.data.rentalId;

      const g = await call(m, "get_rental", { rentalId });
      texts.push(g.text);
      assert.equal(g.env.ok, true, g.text);
      assert.equal(g.env.data.rentalId, rentalId);
      assert.equal(g.env.data.payer, PAYER);

      // occupied: a second reservation is refused by the provider, with a sanitized error
      const again = await call(m, "reserve_resource", { resourceId: "dev-scope-01", durationSec: 300 });
      texts.push(again.text);
      assert.equal(again.env.code, "OCCUPIED");

      // on disk: dir 0700, file 0600; server stored only the hash of the stored key
      assert.equal(statSync(home).mode & 0o777, 0o700);
      assert.equal(statSync(join(home, "secrets.json")).mode & 0o777, 0o600);
      const s = secretsOf(home);
      const rec = s.reservations.find((x: any) => x.rentalId === rentalId);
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
    const env = { PAYG_RENTAL_HOME: home, PAYG_MCP_CAPABILITY: "reserve", PAYG_PAYER_ADDRESS: PAYER, PAYG_HTTP_TIMEOUT_MS: "3000" };
    try {
      // 1st process: the provider commits the reservation but the response is lost
      const m1 = await startMcp({ ...env, PAYG_PROVIDER_URL: proxy.url });
      const lost = await call(m1, "reserve_resource", { resourceId: "dev-scope-01", durationSec: 300 });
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
      const r = await call(m2, "reserve_resource", { resourceId: "dev-scope-01", durationSec: 300 });
      assert.equal(r.env.ok, true, r.text);
      assert.equal(r.env.data.recovered, true);
      const rentalId = r.env.data.rentalId;
      assert.equal(r.env.data.duplicateOf, rentalId);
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

  test("invalid configuration: plain http to a non-loopback host is refused at startup", async () => {
    await assert.rejects(startMcp({ PAYG_PROVIDER_URL: "http://provider.example.com", PAYG_RENTAL_HOME: tempHome() }));
  });
});
