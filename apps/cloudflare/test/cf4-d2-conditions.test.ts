// Task 015 CF-4 exit criterion: "all D-2 condition tests of §3.6 green" (design §3.6, §5.1; D-2 decided
// by the owner 2026-12-26 with three conditions). Local Miniflare only, MOCK only.
//   1. MOCK only: (a) every live/TestNet/settlement-URL setting refuses payg-mcp and the RenterDO, with
//      no key row; (b) bundle scan: cf4-bundle-scan.test.ts; (c) the MOCK key only produces payments the
//      mock facilitator accepts on the pinned genesis, and no other verifier is reachable.
//   2. The sealing key comes only from the RENTER_SEAL_SECRET Worker secret: (a) missing/short -> refused,
//      no key; (b) storage holds only ciphertext; (c) a sealed blob does not open for another renter;
//      (d) reset and idle-tenant deletion destroy the key, and the next first use makes a different one;
//      (e) logs and tool outputs never carry the seed or the secret.
//   3. One coordinator per renter: (a) two concurrent sessions -> one coordinator, one signature, one
//      txId; (b) source scan; (c) a RenterDO reset mid-sign -> SIGNING_CLAIM_UNRESOLVED, no second signature.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import topo from "../../../config/demo/d2-topology.json" with { type: "json" };
import { MOCK_GENESIS_HASH_B64, MOCK_NETWORK } from "../../rental-mcp/src/runtime/mock-constants.ts";
import { mockAddressOfSeed, openSeed } from "../../rental-mcp/src/runtime/persistent-mock-signing.ts";
import { REPO_ROOT } from "../src/build.ts";
import { renterSealAad, renterSealKey } from "../src/mcp/renter-identity.ts";
import { until } from "./fixtures/cf3-harness.ts";
import { type Cf4, connect, MCP, type McpSession, reconnect, startCf4, tenantFor } from "./fixtures/cf4-harness.ts";

const cust = topo.customer;
const renterOf = (user: string, profile = "demo") => `${tenantFor(user)}/${profile}`;

const sealedRow = (dump: any) => (dump.renter_mock_key ?? [])[0] as { sealed: string; address: string } | undefined;
const journalOf = (dump: any) => {
  const row = (dump.payg_protected_files ?? []).find((r: any) => r.name === "payments");
  return row ? (JSON.parse(row.json).payments as any[]) : [];
};
const encodings = (b: Buffer) => [b.toString("hex"), b.toString("base64"), b.toString("base64url")];

async function reserve(s: McpSession, requestId: string) {
  const r = await s.call("reserve_resource", { requestId, resourceId: cust.resourceId, durationSec: cust.durationSec });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.data.rentalId as string;
}

describe("Task 015 CF-4 D-2 condition 1(a) and 2(a): refused configuration, nothing generated", () => {
  const LIVE = [
    ["PAYG_PAYMENT_MODE", "live", "LIVE_MODE_NOT_AUTHORIZED"],
    ["PAYG_LIVE_ACK", "I-understand", "LIVE_MODE_NOT_AUTHORIZED"],
    ["PROVIDER_LIVE_SETTLEMENT", "1", "LIVE_MODE_NOT_AUTHORIZED"],
    ["PAYG_KEYSTORE_PATH", "/tmp/k.json", "LIVE_MODE_NOT_AUTHORIZED"],
    ["PAYG_KEYSTORE", "/tmp/k.json", "LIVE_MODE_NOT_AUTHORIZED"],
    ["ALGOD_URL", "https://testnet-api.algonode.cloud", "SETTLEMENT_URL_NOT_ALLOWED"],
    ["PAYG_ALGOD_URL", "https://testnet-api.algonode.cloud", "SETTLEMENT_URL_NOT_ALLOWED"],
    ["PAYG_INDEXER_URL", "https://testnet-idx.algonode.cloud", "SETTLEMENT_URL_NOT_ALLOWED"],
    ["FACILITATOR_URL", "https://facilitator.example", "SETTLEMENT_URL_NOT_ALLOWED"],
  ] as const;
  const SEAL = [
    ["RENTER_SEAL_SECRET missing", null, "RENTER_SEAL_SECRET_MISSING"],
    ["RENTER_SEAL_SECRET short", "short-secret", "RENTER_SEAL_SECRET_MISSING"],
  ] as const;
  const cases = [
    ...LIVE.map(([k, v, code]) => ({ name: `${k}=${v}`, opts: { mcpEnv: { [k]: v } }, code })),
    ...SEAL.map(([name, secret, code]) => ({ name, opts: { renterSealSecret: secret }, code })),
  ];
  for (const c of cases) {
    test(`${c.name}: payg-mcp and the RenterDO refuse (${c.code}); no key row, no storage written`, async () => {
      const cf = await startCf4(c.opts as any);
      try {
        for (const path of ["/mcp", "/.well-known/oauth-authorization-server", "/authorize"]) {
          const r = await cf.fetch(`${MCP}${path}`, { method: path === "/mcp" ? "POST" : "GET", body: path === "/mcp" ? "{}" : undefined });
          assert.equal(r.status, 503, path);
          assert.equal(((await r.json()) as any).error, c.code, path);
        }
        const renter = renterOf("alice");
        const h = await cf.renter(renter, "handle", renter, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "reserve");
        assert.deepEqual([h.ok, h.code], [false, c.code]);
        assert.equal(await cf.renter(renter, "payer", renter), null, "no key is generated");
        const stats = await cf.renter(renter, "stats");
        assert.equal(stats.refusal, c.code);
        assert.equal(stats.coordinatorsBuilt, 0);
        assert.deepEqual(await cf.renter(renter, "dumpTables"), {}, "nothing stored: no key row, no journal, no policy");
        assert.deepEqual(cf.outbound, []);
      } finally {
        await cf.close();
      }
    });
  }
});

describe("Task 015 CF-4 D-2 conditions 1(c), 2(b)-(e), 3(a), 3(c) on one sandbox", () => {
  let cf: Cf4;
  let alice: McpSession;
  const outputs: string[] = [];
  const call = async (s: McpSession, name: string, args: Record<string, unknown> = {}) => {
    const r = await s.call(name, args);
    outputs.push(JSON.stringify(r));
    return r;
  };
  before(async () => {
    cf = await startCf4();
    alice = await connect(cf, "alice", "demo");
  });
  after(async () => {
    await cf?.close();
  });

  let firstPayer = "";
  test("1(c): the MOCK key's payments are verified and settled only by the mock facilitator on the pinned genesis; no URL is reachable", async () => {
    const rentalId = await reserve(alice, "cf4-c1-0001");
    const a = await call(alice, "activate_rental", { rentalId });
    assert.equal(a.ok, true, JSON.stringify(a));
    const ev = await cf.evidence(tenantFor("alice"));
    assert.equal(ev.mode, "mock");
    const s = ev.settlements.find((x: any) => x.txId === a.data.txId);
    assert.ok(s, "the customer payment settled at the tenant's mock facilitator");
    assert.equal(s.network ?? MOCK_NETWORK, MOCK_NETWORK);
    const dump = await cf.renter(renterOf("alice"), "dumpTables");
    const p = journalOf(dump).find((x) => x.signature?.txId === a.data.txId);
    assert.ok(p, "journaled");
    assert.equal(p.intent.network, MOCK_NETWORK, "pinned TestNet genesis id (MOCK identifier only)");
    assert.equal(p.binding?.network ?? p.intent.network, MOCK_NETWORK);
    assert.ok(MOCK_GENESIS_HASH_B64.startsWith(MOCK_NETWORK.split(":")[1]));
    firstPayer = p.intent.payer;
    assert.equal(firstPayer, sealedRow(dump)!.address);
    const egress = await cf.renter(renterOf("alice"), "egress");
    assert.deepEqual(egress, { refused: true, code: "NETWORK_REFUSED" }, "the RenterDO cannot fetch any URL");
    const probe = (await (await cf.fetch(`${MCP}/__test/egress`)).json()) as any;
    assert.equal(probe.refused, true);
    assert.equal(probe.code, "NETWORK_REFUSED");
    assert.deepEqual(cf.outbound, [], "no request left workerd");
    await call(alice, "release_rental", { rentalId });
  });

  test("2(b): the RenterDO's storage holds the MOCK key only as ciphertext (no seed, no secret, no derived key)", async () => {
    const renter = renterOf("alice");
    const dump = await cf.renter(renter, "dumpTables");
    const row = sealedRow(dump)!;
    assert.match(row.sealed, /^enc:v1:[A-Za-z0-9_-]+$/);
    const key = renterSealKey(cf.renterSealSecret, renter);
    const seed = openSeed(key, renterSealAad(renter), row.sealed);
    assert.equal(mockAddressOfSeed(seed), row.address, "the stored blob is this renter's key");
    const text = JSON.stringify(dump);
    for (const s of [...encodings(seed), ...encodings(key), cf.renterSealSecret!])
      assert.ok(!text.includes(s), "plaintext secret material in storage");
  });

  test("2(c): a sealed blob does not open with another renter's derived key or binding", async () => {
    const renter = renterOf("alice");
    const sealed = sealedRow(await cf.renter(renter, "dumpTables"))!.sealed;
    const other = renterOf("bob");
    assert.throws(() => openSeed(renterSealKey(cf.renterSealSecret, other), renterSealAad(other), sealed), /does not open/);
    assert.throws(() => openSeed(renterSealKey(cf.renterSealSecret, other), renterSealAad(renter), sealed), /does not open/);
    assert.throws(() => openSeed(renterSealKey(cf.renterSealSecret, renter), renterSealAad(other), sealed), /does not open/);
    assert.throws(
      () => openSeed(renterSealKey(cf.renterSealSecret, `${tenantFor("alice")}/readonly`), renterSealAad(renter), sealed),
      /does not open/,
    );
    const bob = await connect(cf, "bob", "demo");
    await bob.call("list_resources");
    const bobSealed = sealedRow(await cf.renter(other, "dumpTables"))!.sealed;
    assert.notEqual(bobSealed, sealed);
    assert.throws(() => openSeed(renterSealKey(cf.renterSealSecret, renter), renterSealAad(renter), bobSealed), /does not open/);
    await bob.close();
  });

  test("3(a): two concurrent MCP sessions of one renter share one coordinator: one signature, one txId", async () => {
    const renter = renterOf("alice");
    const second = await connect(cf, "alice", "demo"); // another client, another session, same renter identity
    assert.notEqual(second.transport.sessionId, alice.transport.sessionId);
    const rentalId = await reserve(alice, "cf4-c3a-0001");
    const before = await cf.renter(renter, "stats");
    await cf.renter(renter, "holdNextSign");
    const p1 = call(alice, "activate_rental", { rentalId });
    await until("signature parked", async () => (await cf.renter(renter, "stats")).signHeld);
    const p2 = call(second, "activate_rental", { rentalId });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await cf.renter(renter, "releaseSign"), true);
    const [a1, a2] = await Promise.all([p1, p2]);
    assert.equal(a1.ok, true, JSON.stringify(a1));
    const txIds = new Set([a1, a2].filter((a) => a.ok).map((a) => a.data.txId));
    assert.equal(txIds.size, 1, "one txId");
    if (!a2.ok) assert.equal(a2.retryable, true, `the other session sees the claim: ${JSON.stringify(a2)}`);
    const after = await cf.renter(renter, "stats");
    assert.equal(after.instanceId, before.instanceId);
    assert.equal(after.coordinatorsBuilt, 1, "exactly one PaymentCoordinator in this RenterDO");
    assert.equal(after.coordinatorsInIsolate, 1, "and none elsewhere in the isolate for this renter");
    assert.equal(after.signatures - before.signatures, 1, "one signature");
    const ev = await cf.evidence(tenantFor("alice"));
    assert.equal(ev.settlements.filter((s: any) => s.txId === a1.data.txId).length, 1, "one settlement");
    await call(alice, "release_rental", { rentalId });
    await second.close();
  });

  test("2(e): no log line and no tool output carries the seed, the derived key or RENTER_SEAL_SECRET", async () => {
    const renter = renterOf("alice");
    const key = renterSealKey(cf.renterSealSecret, renter);
    const seed = openSeed(key, renterSealAad(renter), sealedRow(await cf.renter(renter, "dumpTables"))!.sealed);
    const logs: string[] = await cf.renter(renter, "logs");
    assert.ok(logs.length > 5, "the RenterDO logged");
    const all = [...logs, ...outputs].join("\n");
    for (const s of [...encodings(seed), ...encodings(key), cf.renterSealSecret!])
      assert.ok(!all.includes(s), "secret material in a log line or tool output");
    assert.ok(all.includes(firstPayer), "the (public) payer address is allowed and does appear");
  });

  test("3(c): a RenterDO reset in the middle of signing -> SIGNING_CLAIM_UNRESOLVED, never a second signature", async () => {
    const renter = renterOf("alice");
    const rentalId = await reserve(alice, "cf4-c3c-0001");
    const s0 = await cf.renter(renter, "stats");
    const settled0 = (await cf.evidence(tenantFor("alice"))).calls.filter((c: any) => c.kind === "settle").length;
    await cf.renter(renter, "holdNextSign");
    const pending = alice.call("activate_rental", { rentalId }).catch((e) => ({ thrown: String(e) }));
    await until("signature parked", async () => (await cf.renter(renter, "stats")).signHeld);
    const claim = journalOf(await cf.renter(renter, "dumpTables")).find((p) => p.signingClaim?.status === "signing");
    assert.ok(claim, "the signing claim is journaled before signing");
    await cf.renter(renter, "evict").catch(() => null);
    await pending;
    const again = await call(alice, "activate_rental", { rentalId });
    assert.equal(again.ok, false, JSON.stringify(again));
    assert.equal(again.code, "SIGNING_CLAIM_UNRESOLVED");
    const s1 = await cf.renter(renter, "stats");
    assert.notEqual(s1.instanceId, s0.instanceId, "a new RenterDO instance");
    assert.equal(s1.signatures, 0, "the new instance never signs the claimed payment");
    assert.equal(s1.coordinatorsBuilt, 1);
    const again2 = await call(alice, "activate_rental", { rentalId });
    assert.equal(again2.code, "SIGNING_CLAIM_UNRESOLVED", "stable: fail closed, not retried into a signature");
    assert.equal((await cf.renter(renter, "stats")).signatures, 0);
    const settled1 = (await cf.evidence(tenantFor("alice"))).calls.filter((c: any) => c.kind === "settle").length;
    assert.equal(settled1, settled0, "nothing was submitted for the claimed payment");
  });

  test("2(d) reset: the sandbox remedy destroys the key row and the renter's records; the next first use has a different key", async () => {
    const renter = renterOf("alice");
    const before = sealedRow(await cf.renter(renter, "dumpTables"))!;
    const token = alice.provider.saved!.access_token;
    const r = await cf.fetch(`${MCP}/mcp/reset`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200, await r.clone().text());
    assert.deepEqual(await r.json(), { reset: true });
    const gone = await cf.renter(renter, "dumpTables");
    assert.equal(sealedRow(gone), undefined, "key row destroyed");
    assert.equal(journalOf(gone).length, 0, "journal destroyed (the stuck claim too)");
    assert.ok(!JSON.stringify(gone).includes(before.sealed));
    const list = await call(alice, "list_rentals");
    assert.equal(list.ok, true, JSON.stringify(list));
    assert.equal(JSON.stringify(list.data).includes("rnt_"), false, "no rentals left for this identity");
    const now = sealedRow(await cf.renter(renter, "dumpTables"))!;
    assert.ok(now, "a new key on the next first use");
    assert.notEqual(now.address, before.address, "a different key");
    assert.notEqual(now.address, firstPayer);
    assert.equal((await cf.renter(renter, "stats")).payer, now.address, "the old address can no longer sign for this renter");
    const ro = await cf.fetch(`${MCP}/mcp/reset`, { method: "GET", headers: { authorization: `Bearer ${token}` } });
    assert.equal(ro.status, 405);
    assert.equal((await cf.fetch(`${MCP}/mcp/reset`, { method: "POST" })).status, 401, "reset needs the renter's token");
  });
});

describe("Task 015 CF-4 D-2 condition 2(d): idle-tenant deletion destroys the key (D-13(a))", () => {
  test("after IDLE_TTL_MS without pending work the RenterDO deletes itself; the next first use generates a different key", async () => {
    const cf = await startCf4({ alarmVars: { IDLE_TTL_MS: "2000", RECONCILE_INTERVAL_MS: "500" } });
    try {
      const renter = renterOf("carol");
      const s = await connect(cf, "carol", "demo");
      const rentalId = await reserve(s, "cf4-idle-0001");
      const a = await s.call("activate_rental", { rentalId });
      assert.equal(a.ok, true, JSON.stringify(a));
      assert.equal((await s.call("release_rental", { rentalId })).ok, true);
      const first = sealedRow(await cf.renter(renter, "dumpTables"))!;
      assert.ok(first);
      const alarm = await cf.renter(renter, "alarmState");
      assert.ok(alarm.alarmAt !== null, "idle deadline armed");
      await until("idle deletion", async () => Object.keys(await cf.renter(renter, "dumpTables")).length === 0, 20_000, 250);
      const s2 = await reconnect(cf, s.provider); // the idle session was deleted too; the OAuth grant is still valid
      const l = await s2.call("list_rentals");
      assert.equal(l.ok, true, JSON.stringify(l));
      assert.ok(!JSON.stringify(l.data).includes(rentalId), "records deleted with the key");
      const second = sealedRow(await cf.renter(renter, "dumpTables"))!;
      assert.notEqual(second.address, first.address, "a different key after deletion");
      await s2.close();
    } finally {
      await cf.close();
    }
  });
});

describe("Task 015 CF-4 D-2 condition 3(b): no code path outside RenterDO constructs a coordinator or signer", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  test("Workers sources: no `new PaymentCoordinator(`/`new GuardedSigner(`; the hosted runtime is built only in mcp/renter-do.ts", () => {
    const src = join(REPO_ROOT, "apps/cloudflare/src");
    const builders: string[] = [];
    for (const f of files(src)) {
      const text = readFileSync(f, "utf8");
      assert.ok(!/new\s+(PaymentCoordinator|GuardedSigner)\s*\(/.test(text), `${relative(REPO_ROOT, f)} constructs a coordinator/signer`);
      if (/createHostedMockPaymentRuntime\s*\(/.test(text)) builders.push(relative(REPO_ROOT, f));
      if (!f.endsWith("renter-do.ts")) assert.ok(!/createMockPaymentRuntime|createLivePaymentRuntime/.test(text), relative(REPO_ROOT, f));
    }
    assert.deepEqual(builders, ["apps/cloudflare/src/mcp/renter-do.ts"]);
    const session = readFileSync(join(src, "mcp/session-do.ts"), "utf8");
    assert.ok(!/renter-do\.ts|hosted-mock-runtime|payments/.test(session.replace(/^\/\/.*$/gm, "")), "the session DO is transport only");
  });

  test("rental-mcp: the hosted runtime is the only coordinator constructor that a Workers bundle can reach", () => {
    const rt = join(REPO_ROOT, "apps/rental-mcp/src");
    const ctors = files(rt)
      .filter((f) => /new\s+PaymentCoordinator\s*\(/.test(readFileSync(f, "utf8")))
      .map((f) => relative(REPO_ROOT, f))
      .sort();
    // live-runtime.ts, mock-runtime.ts and payments/live/* are Node-only; cf4-bundle-scan.test.ts proves
    // none of them is an input of the payg-mcp bundle.
    assert.deepEqual(ctors, [
      "apps/rental-mcp/src/payments/live/optin-run.ts",
      "apps/rental-mcp/src/runtime/hosted-mock-runtime.ts",
      "apps/rental-mcp/src/runtime/live-runtime.ts",
      "apps/rental-mcp/src/runtime/mock-runtime.ts",
    ]);
  });
});
