// Task 011.0 (Phase 0, trust & correctness): mock settlement is never presented as chain evidence.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { openDb, SCHEMA_V1 } from "../src/db.ts";
import { createProviderInstance } from "../src/provider-instance.ts";
import { SettlementConfigError } from "../src/settlement-endpoints.ts";
import { silentLogger } from "../src/util.ts";
import {
  activeRental,
  FakeClock,
  MockChain,
  MockFacilitator,
  makeHarness,
  newKey,
  privateTempDir,
  reserve,
  signFor,
  startMockAlgod,
} from "./helpers.ts";

let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  algod = await startMockAlgod();
});
after(() => algod.close());

const view = async (h: ReturnType<typeof makeHarness>, rentalId: string, key: Record<string, string>) =>
  (await (await h.request(`/rentals/${rentalId}`, { headers: key })).json()) as any;

describe("Task 011.0 mock evidence honesty", () => {
  test("mock provider never emits an explorer URL, chain evidenceSource or a round", async () => {
    const h = makeHarness(); // mock is the default; the harness even has an explorer builder configured
    const r = await activeRental(h, algod.url);
    await h.reconciler.runOnce(); // backfill path must not add a round either
    const v = await view(h, r.rentalId, r.key);
    const raw = JSON.stringify(v);
    assert.equal(v.mode, "MOCK");
    assert.ok(!raw.includes("lora.algokit.io"));
    assert.ok(!/explorer[^"]*":"http/i.test(raw));
    assert.ok(!raw.includes('"evidenceSource":"chain"'));
    for (const p of v.payments) {
      assert.equal(p.explorerUrl, null);
      assert.equal(p.confirmedRound, null);
      assert.equal(p.evidenceSource, "mock");
      assert.equal(p.mock.settlementId, p.txId);
    }
    const rows = h.db.prepare("SELECT evidence_source, confirmed_round FROM payment_events").all() as any[];
    assert.deepEqual(
      rows.map((x) => [x.evidence_source, x.confirmed_round]),
      [["mock", null]],
    );
  });

  test("a legacy 'chain' row is never shown as chain evidence by a mock provider", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    h.db.prepare("UPDATE payment_events SET evidence_source = 'chain', confirmed_round = 2000001").run();
    const p = (await view(h, r.rentalId, r.key)).payments[0];
    assert.equal(p.evidenceSource, "legacy_unlabeled");
    assert.equal(p.confirmedRound, null);
    assert.equal(p.explorerUrl, null);
  });

  test("pending (unknown) and failed payments carry no evidence source and no simulated confirmation", async () => {
    const h = makeHarness();
    h.facilitator.settleImpl = async () => ({
      success: false,
      errorReason: "timeout_waiting_confirmation",
      transaction: "",
      network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
    });
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const key = { "X-Renter-Key": body.renterKey as string };
    const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
    const s = await signFor(r402, who.keyB64, algod.url);
    await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: { ...key, "PAYMENT-SIGNATURE": s.header } });
    let p = (await view(h, body.rentalId, key)).payments[0];
    assert.equal(p.status, "unknown");
    assert.deepEqual([p.evidenceSource, p.confirmedRound, p.explorerUrl], [null, null, null]);
    assert.equal(p.mock.confirmation, "simulated_unknown");
    // definitively absent after lastValid → failed: still no evidence, never "confirmed"
    h.chain.results.set(s.txId, { status: "not_found", nodeRound: 10_000_000, indexerRound: 10_000_000 } as any);
    h.clock.advance(3600);
    await h.reconciler.runOnce();
    p = (await view(h, body.rentalId, key)).payments[0];
    assert.equal(p.status, "failed");
    assert.deepEqual([p.evidenceSource, p.confirmedRound, p.explorerUrl], [null, null, null]);
    assert.equal(p.mock.confirmation, "simulated_failed");
  });

  test("the reserved chain vocabulary (testnet) is kept in RentalService", async () => {
    const h = makeHarness({ settlementMode: "testnet" });
    const r = await activeRental(h, algod.url);
    const v = await view(h, r.rentalId, r.key);
    assert.equal(v.mode, "TESTNET");
    assert.equal(v.payments[0].evidenceSource, "chain");
    assert.equal(typeof v.payments[0].confirmedRound, "number");
    assert.ok(String(v.payments[0].explorerUrl).endsWith(r.txId));
    assert.ok(!("mock" in v.payments[0]));
  });

  for (const mode of ["testnet", "mainnet", undefined] as const) {
    test(`createProviderInstance refuses settlement mode ${mode}`, () => {
      const dir = privateTempDir("payg-011-");
      assert.throws(
        () =>
          createProviderInstance(
            {
              payTo: "X",
              dbPath: join(dir, "x.sqlite"),
              introspectSecret: "x".repeat(32),
              timing: { settleSafetySec: 15, renewSafetySec: 45, quoteSec: 60 },
              resources: [],
            },
            {
              facilitator: new MockFacilitator(),
              chain: new MockChain(),
              clock: new FakeClock().now,
              log: silentLogger,
              settlementMode: mode as any,
            },
          ),
        (e: unknown) => e instanceof SettlementConfigError && e.code === "LIVE_MODE_NOT_AUTHORIZED",
      );
    });
  }
});

describe("Task 011.0 migration v3 (evidence_source 'mock')", () => {
  test("an existing v2 DB is migrated: rows, rowids and indexes kept, 'mock' accepted", () => {
    const path = join(privateTempDir("payg-011-mig-"), "old.sqlite");
    const old = new DatabaseSync(path);
    old.exec(SCHEMA_V1);
    old.exec("ALTER TABLE payment_events ADD COLUMN settle_response TEXT");
    old.exec("ALTER TABLE payment_events ADD COLUMN facilitator_settled_at INTEGER");
    old.exec("PRAGMA user_version = 2");
    old.prepare("INSERT INTO rentals VALUES ('r1','res',1,'a','P',60,'5','ACTIVE',10,11,71,NULL,NULL,'h1','i1','q1',1,1)").run();
    const pay = (id: string, src: string, rowid: number) =>
      `INSERT INTO payment_events (rowid, payment_id, tx_id, rental_id, kind, payer, pay_to, asa_id, amount, network, first_valid, last_valid, status, settled_at, confirmed_round, evidence_source, created_at, updated_at, settle_response, facilitator_settled_at) VALUES (${rowid}, '${id}', 'tx-${id}', 'r1', 'activation', 'P', 'T', '1', '5', 'n', 1, 2, '${id === "p1" ? "confirmed" : "failed"}', 11, 77, '${src}', 1, 1, '{}', 11)`;
    old.exec(pay("p1", "chain", 5));
    old.exec(pay("p2", "facilitator", 9));
    assert.throws(() => old.exec("UPDATE payment_events SET evidence_source = 'mock'"), /CHECK constraint/);
    old.close();

    const db = openDb(path);
    assert.equal((db.prepare("PRAGMA user_version").get() as any).user_version, 3);
    const rows = db.prepare("SELECT rowid, * FROM payment_events ORDER BY rowid").all() as any[];
    assert.deepEqual(
      rows.map((r) => [r.rowid, r.payment_id, r.evidence_source, r.confirmed_round, r.settle_response, r.facilitator_settled_at]),
      [
        [5, "p1", "chain", 77, "{}", 11], // existing labels are not rewritten
        [9, "p2", "facilitator", 77, "{}", 11],
      ],
    );
    db.exec("UPDATE payment_events SET evidence_source = 'mock' WHERE payment_id = 'p2'");
    assert.throws(() => db.exec("UPDATE payment_events SET evidence_source = 'bogus'"), /CHECK constraint/);
    const idx = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='payment_events' AND sql IS NOT NULL").all() as any[]
    )
      .map((r) => r.name)
      .sort();
    assert.deepEqual(idx, ["one_live_activation", "one_live_renewal_payment"]);
    // the one-live-activation invariant still holds after the rebuild
    assert.throws(
      () =>
        db.exec(
          "INSERT INTO payment_events (payment_id, tx_id, rental_id, kind, payer, pay_to, asa_id, amount, network, first_valid, last_valid, status, created_at, updated_at) VALUES ('p3','tx-p3','r1','activation','P','T','1','5','n',1,2,'settling',1,1)",
        ),
      /UNIQUE constraint/,
    );
    assert.equal((db.prepare("PRAGMA foreign_key_check").all() as any[]).length, 0);
    db.close();
    // reopening is a no-op
    const again = openDb(path);
    assert.equal((again.prepare("SELECT count(*) n FROM payment_events").get() as any).n, 2);
    again.close();
  });

  test("a fresh DB is created at v3", () => {
    const db = openDb(join(privateTempDir("payg-011-new-"), "new.sqlite"));
    assert.equal((db.prepare("PRAGMA user_version").get() as any).user_version, 3);
    db.close();
  });
});
