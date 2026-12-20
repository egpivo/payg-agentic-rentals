// Task 010.1 D1 review (owner Decisions 1 and 2):
// - Reservation identity: requestId stays bound to the renter identity of its MCP home (agentRef +
//   per-reservation renterKey); a different renter never inherits or reaches it, at the MCP or at
//   the provider; a payer change across processes cannot alter the reservation's terms.
// - Drill prerequisites: (A) reserved-but-unsigned + restart → new ephemeral payer cannot take over,
//   fail closed, nothing signed or paid; (B) signed-but-unconfirmed + SIGKILL + restart → recovery of
//   the exact original bytes, one signature, one settlement, same paymentId/txId.
// Real processes (MCP binary, rental-server, device-sim, mock facilitator) on 127.0.0.1. No sleeps:
// barriers are ready lines, a gate proxy and a facilitator that parks settle until released.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { activationPaymentId } from "../src/lifecycle.ts";
import { call, MAIN, type McpProc, type Provider, ROOT, sharedCatalog, startHttp, startMcp, startProvider, tempHome } from "./helpers.ts";
import { NODE_ARGS, payerOf, signedLines, startMcpProc, startStack } from "./runtime-helpers.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const secretsOf = (home: string) => JSON.parse(readFileSync(join(home, "secrets.json"), "utf8"));
const RESERVE = { PAYG_PAYMENT_MODE: "mock", PAYG_MCP_CAPABILITY: "reserve", PAYG_DEVICE_URL: "http://127.0.0.1:9" };
const rowsOf = (p: Provider) => p.h.db.prepare("SELECT rental_id, agent_ref, idempotency_key, renter_key_hash FROM rentals").all() as any[];

const readBody = (req: IncomingMessage) =>
  new Promise<string>((r) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
    });
    req.on("end", () => r(b));
  });

/** Forwards to the provider; holds POST /rentals until `expect` of them have arrived (a barrier). */
async function gateProxy(target: string, expect: number) {
  const parked: (() => void)[] = [];
  return startHttp(async (req, res) => {
    const body = await readBody(req);
    if (req.method === "POST" && req.url === "/rentals") {
      await new Promise<void>((go) => {
        parked.push(go);
        if (parked.length === expect) for (const g of parked) g();
      });
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && k !== "host" && k !== "connection") headers[k] = v;
    const up = await fetch(`${target}${req.url}`, { method: req.method, headers, body: body || undefined });
    res.writeHead(up.status, { "content-type": "application/json" });
    res.end(await up.text());
  });
}

describe("D1 review, Decision 1: reservation identity binding", () => {
  let p: Provider;
  const open: McpProc[] = [];
  before(async () => {
    p = await startProvider({ catalog: sharedCatalog }); // non-exclusive: occupancy never masks identity
  });
  after(async () => {
    for (const m of open) await m.close().catch(() => undefined);
    await p.close();
  });
  const mcp = async (home: string, url = p.url) => {
    const m = await startMcp({ ...RESERVE, PAYG_PROVIDER_URL: url, PAYG_MCP_HOME: home });
    open.push(m);
    return m;
  };
  const reserve = (m: McpProc, requestId: string, durationSec = 300, resourceId = "lic-seat-01") =>
    call(m, "reserve_resource", { requestId, resourceId, durationSec });

  test("same requestId, same renter (same home), different mock process → the original reservation is replayed", async () => {
    const home = tempHome();
    const m1 = await mcp(home);
    const first = await reserve(m1, "req-id-same-001");
    assert.equal(first.env.ok, true, first.text);
    const payer1 = payerOf(m1.stderr());
    await m1.close();
    const before = rowsOf(p).length;

    const m2 = await mcp(home);
    assert.notEqual(payerOf(m2.stderr()), payer1); // a new ephemeral payer
    const again = await reserve(m2, "req-id-same-001");
    assert.equal(again.env.ok, true, again.text);
    assert.deepEqual([again.env.data.rentalId, again.env.data.replayed], [first.env.data.rentalId, true]);
    assert.equal(rowsOf(p).length, before); // nothing new at the provider
    // The stored request is unchanged: original payer, original identity and credentials.
    const rec = secretsOf(home).reservations.find((r: any) => r.requestId === "req-id-same-001");
    assert.equal(rec.request.payer, payer1);
    const g = await call(m2, "get_rental", { rentalId: first.env.data.rentalId });
    assert.equal(g.env.data.payer, payer1); // reservation terms (payer) never rewritten
  });

  test("same requestId, altered parameters → CONFLICT, nothing sent", async () => {
    const home = tempHome();
    const m = await mcp(home);
    const first = await reserve(m, "req-id-alter-01");
    assert.equal(first.env.ok, true, first.text);
    const before = rowsOf(p).length;
    assert.equal((await reserve(m, "req-id-alter-01", 600)).env.code, "CONFLICT");
    assert.equal((await reserve(m, "req-id-alter-01", 300, "other-resource")).env.code, "CONFLICT");
    assert.equal(rowsOf(p).length, before);
    assert.equal(secretsOf(home).reservations.length, 1);
  });

  test("same requestId, different renter (different home) → own reservation; never sees or acts on the other's", async () => {
    const homeA = tempHome();
    const homeB = tempHome();
    const a = await mcp(homeA);
    const b = await mcp(homeB);
    const ra = await reserve(a, "req-id-shared-1");
    const rb = await reserve(b, "req-id-shared-1");
    assert.equal(ra.env.ok, true, ra.text);
    assert.equal(rb.env.ok, true, rb.text);
    assert.notEqual(ra.env.data.rentalId, rb.env.data.rentalId);
    assert.equal(rb.env.data.replayed, false);
    const sa = secretsOf(homeA);
    const sb = secretsOf(homeB);
    assert.notEqual(sa.agentRef, sb.agentRef);
    // B cannot read, activate, operate or release A's rental (no credential), and vice versa.
    for (const tool of ["get_rental", "activate_rental", "release_rental"])
      assert.equal((await call(b, tool, { rentalId: ra.env.data.rentalId })).env.code, "NO_CREDENTIAL", tool);
    assert.equal((await call(a, "get_rental", { rentalId: rb.env.data.rentalId })).env.code, "NO_CREDENTIAL");
    // Provider rows: distinct agent refs, distinct renter keys.
    const rows = rowsOf(p).filter((r) => [ra.env.data.rentalId, rb.env.data.rentalId].includes(r.rental_id));
    assert.equal(new Set(rows.map((r) => r.agent_ref)).size, 2);
    assert.equal(new Set(rows.map((r) => r.renter_key_hash)).size, 2);
  });

  test("provider: another agent replaying a stolen idempotencyKey never reaches the original rental", async () => {
    const home = tempHome();
    const a = await mcp(home);
    const ra = await reserve(a, "req-id-steal-01");
    assert.equal(ra.env.ok, true, ra.text);
    const rec = secretsOf(home).reservations[0];
    const agentRef = secretsOf(home).agentRef;
    const post = (ref: string, key: string) =>
      fetch(`${p.url}/rentals`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Agent-Ref": ref, "X-Renter-Key": key },
        body: JSON.stringify({ ...rec.request, idempotencyKey: rec.idempotencyKey }),
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    // Same agentRef + idempotencyKey but another renterKey → refused (no replay of A's rental).
    const sameAgent = await post(agentRef, randomBytes(32).toString("base64url"));
    assert.equal(sameAgent.status, 409);
    assert.ok(!JSON.stringify(sameAgent.body).includes(ra.env.data.rentalId));
    // Another agentRef: idempotency is scoped per agent → a separate rental, never A's.
    const other = await post(`mcp-${randomBytes(8).toString("hex")}`, randomBytes(32).toString("base64url"));
    assert.notEqual(other.body.rental?.rentalId ?? other.body.rentalId, ra.env.data.rentalId);
    // A's rental is still only reachable with A's renterKey.
    const peek = await fetch(`${p.url}/rentals/${ra.env.data.rentalId}`, {
      headers: { "X-Renter-Key": randomBytes(32).toString("base64url") },
    });
    assert.equal(peek.status, 404);
  });

  test("concurrent retries from different renters with the same requestId are isolated (barrier)", async () => {
    const gate = await gateProxy(p.url, 2);
    try {
      const homeA = tempHome();
      const homeB = tempHome();
      const a = await mcp(homeA, gate.url);
      const b = await mcp(homeB, gate.url);
      const [ra, rb] = await Promise.all([reserve(a, "req-id-race-001"), reserve(b, "req-id-race-001")]);
      assert.equal(ra.env.ok, true, ra.text);
      assert.equal(rb.env.ok, true, rb.text);
      assert.notEqual(ra.env.data.rentalId, rb.env.data.rentalId);
      assert.equal((await call(a, "get_rental", { rentalId: rb.env.data.rentalId })).env.code, "NO_CREDENTIAL");
      assert.equal((await call(b, "get_rental", { rentalId: ra.env.data.rentalId })).env.code, "NO_CREDENTIAL");
      assert.equal((await call(a, "get_rental", { rentalId: ra.env.data.rentalId })).env.ok, true);
      assert.equal((await call(b, "get_rental", { rentalId: rb.env.data.rentalId })).env.ok, true);
      // Retries after the race replay each renter's own reservation only.
      assert.equal((await reserve(a, "req-id-race-001")).env.data.rentalId, ra.env.data.rentalId);
      assert.equal((await reserve(b, "req-id-race-001")).env.data.rentalId, rb.env.data.rentalId);
    } finally {
      await gate.close();
    }
  });
});

describe("D1 review, Decision 2A: reserved but unsigned, then restart → fail closed", () => {
  let s: Awaited<ReturnType<typeof startStack>>;
  before(async () => {
    s = await startStack();
  });
  after(() => s.stop());

  test("a new ephemeral payer cannot take over the reservation; nothing is signed or paid", async () => {
    const home = s.newHome("home-2a");
    const m1 = await startMcp(s.mcpEnv(home));
    const r = await call(m1, "reserve_resource", { requestId: "req-2a-000001", resourceId: "dev-scope-01", durationSec: 300 });
    assert.equal(r.env.ok, true, r.text);
    const rentalId = r.env.data.rentalId as string;
    const payer1 = payerOf(m1.stderr());
    await m1.close();

    const m2 = await startMcp(s.mcpEnv(home));
    try {
      assert.notEqual(payerOf(m2.stderr()), payer1);
      const a = await call(m2, "activate_rental", { rentalId });
      assert.equal(a.env.ok, false, a.text);
      assert.equal(a.env.code, "INTENT_PAYER_MISMATCH");
      assert.equal(signedLines(m2.stderr()).length, 0);
      const ev = await s.evidence();
      assert.deepEqual([ev.settlements.length, ev.calls.verify.length, ev.calls.settle.length], [0, 0, 0]);
      assert.equal(s.journal(home).data.payments.length, 0); // no payment record, no bytes
      const db = new DatabaseSync(s.dbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT state, payer FROM rentals WHERE rental_id = ?").get(rentalId) as any;
        assert.deepEqual([row.state, row.payer], ["HELD", payer1]); // reservation untouched
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM payment_events").get() as any).n, 0);
      } finally {
        db.close();
      }
      // Stored request unchanged.
      assert.equal(secretsOf(home).reservations[0].request.payer, payer1);
    } finally {
      await m2.close();
    }
  });
});

describe("D1 review, Decision 2B: signed but not confirmed, SIGKILL, restart on the same journal", () => {
  let s: Awaited<ReturnType<typeof startStack>>;
  before(async () => {
    s = await startStack({ holdSettle: true });
  });
  after(() => s.stop());

  test("recovery uses the exact original bytes: one signature, one settlement, same paymentId and txId", async () => {
    const home = s.newHome("home-2b");
    const m1 = await startMcpProc(s.mcpEnv(home));
    const r = await call(m1, "reserve_resource", { requestId: "req-2b-000001", resourceId: "dev-scope-01", durationSec: 300 });
    assert.equal(r.env.ok, true, r.text);
    const rentalId = r.env.data.rentalId as string;
    const pending = call(m1, "activate_rental", { rentalId }).catch(() => null); // never answered

    // Deterministic kill point: the facilitator parked the settle, so the MCP has journaled the signature.
    const heldTxId = JSON.parse(await s.fac.waitFor(/"event":"mock_facilitator\.settle_held"/)).txId as string;
    const j1 = s.journal(home).data.payments;
    assert.equal(j1.length, 1);
    assert.equal(j1[0].paymentId, activationPaymentId(rentalId));
    assert.ok(["signed", "submitted"].includes(j1[0].state), j1[0].state);
    assert.equal(j1[0].txId, heldTxId);
    const bytes1 = JSON.parse(readFileSync(join(home, "payments.json"), "utf8")).payments[0].signature.signedTxnB64 as string;
    const stderr1 = m1.stderr();
    process.kill(m1.pid, "SIGKILL");
    await m1.exited;
    await pending;
    assert.equal(signedLines(stderr1).length, 1);

    // Let the provider's settlement complete, then wait for its confirmation.
    const rel = (await (await fetch(`${s.facUrl}/_mock/release-settle`, { method: "POST" })).json()) as any;
    assert.equal(rel.released, 1);
    await s.server.waitFor(new RegExp(`"event":"rental\\.active".*${rentalId}`));

    // Restart on the same home/journal: startup recovery resolves the payment without signing.
    const m2 = await startMcpProc(s.mcpEnv(home));
    try {
      const j2 = s.journal(home).data.payments;
      assert.equal(j2.length, 1); // no new payment id
      assert.deepEqual([j2[0].paymentId, j2[0].txId, j2[0].state], [j1[0].paymentId, heldTxId, "confirmed"]);
      const bytes2 = JSON.parse(readFileSync(join(home, "payments.json"), "utf8")).payments[0].signature.signedTxnB64 as string;
      assert.equal(sha(bytes2), sha(bytes1)); // byte-identical

      // The token is recovered by rotation; nothing is paid or signed again.
      const a = await call(m2, "activate_rental", { rentalId });
      assert.equal(a.env.ok, true, a.text);
      assert.deepEqual([a.env.data.txId, a.env.data.paymentId], [heldTxId, j1[0].paymentId]);
      const op = await call(m2, "operate_device", { rentalId, operation: "measure" });
      assert.equal(op.env.ok, true, op.text);

      assert.equal(signedLines(stderr1).length + signedLines(m2.stderr()).length, 1); // exactly one signing
      const ev = await s.evidence();
      assert.equal(ev.settlements.length, 1); // exactly one settlement
      assert.equal(ev.calls.settle.length, 1);
      assert.equal(ev.settlements[0].txId, heldTxId);
      assert.equal(ev.settlements[0].signedTxnSha256, sha(bytes1)); // the settled bytes are the journaled bytes
      const db = new DatabaseSync(s.dbPath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT tx_id, status FROM payment_events WHERE rental_id = ?").all(rentalId) as any[];
        assert.deepEqual(
          rows.map((x) => [x.tx_id, x.status]),
          [[heldTxId, "confirmed"]],
        );
      } finally {
        db.close();
      }
    } finally {
      await m2.close();
    }
  });
});

describe("D1 final review, Fix 2: tampered reservation identity fails closed", () => {
  /** Start the real MCP binary; it must refuse before serving. Returns exit status + logged code. */
  const startRefused = (s: Awaited<ReturnType<typeof startStack>>, home: string) => {
    const r = spawnSync(process.execPath, [...NODE_ARGS, MAIN], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", ...s.mcpEnv(home) },
      input: "",
      encoding: "utf8",
      timeout: 60_000,
    });
    const line = r.stderr.split("\n").find((l) => l.includes('"event":"secrets.refused"'));
    const ev = line ? JSON.parse(line) : {};
    return { status: r.status, code: ev.code ?? null, message: String(ev.message ?? ""), stdout: r.stdout, stderr: r.stderr };
  };

  // [case, tamper, logged refusal code, store code named in the message]
  const cases: [string, (d: any) => void, string, string][] = [
    [
      "record agentRef",
      (d) => (d.reservations[0].agentRef = `mcp-${randomBytes(16).toString("base64url")}`),
      "PERSISTENCE_FAILED",
      "SECRETS_CORRUPT",
    ],
    ["record providerUrl", (d) => (d.reservations[0].providerUrl = "http://127.0.0.1:1"), "PROVIDER_MISMATCH", "another provider"],
    [
      "store + record providerUrl",
      (d) => {
        d.providerUrl = "http://127.0.0.1:1";
        d.reservations[0].providerUrl = "http://127.0.0.1:1";
      },
      "PROVIDER_MISMATCH",
      "another provider",
    ],
  ];
  for (const [name, tamper, code, detail] of cases) {
    test(`tampered ${name} → MCP refuses to start (${code}); no access, activation or payment`, async (tc) => {
      const s = await startStack(); // fresh provider per case (exclusive resource)
      tc.after(() => s.stop());
      const home = s.newHome(`home-tamper-${name.replace(/\W+/g, "-")}`);
      const m1 = await startMcp(s.mcpEnv(home));
      const r = await call(m1, "reserve_resource", { requestId: "req-tamper-0001", resourceId: "dev-scope-01", durationSec: 300 });
      assert.equal(r.env.ok, true, r.text);
      const rentalId = r.env.data.rentalId as string;
      const payer1 = payerOf(m1.stderr());
      await m1.close();

      const file = join(home, "secrets.json");
      const d = JSON.parse(readFileSync(file, "utf8"));
      tamper(d);
      writeFileSync(file, JSON.stringify(d), { mode: 0o600 });
      const tampered = readFileSync(file, "utf8");

      // Fail closed: the store is refused at startup, before any tool (reserve_resource with the
      // original requestId, get_rental, activate_rental, release_rental) can be served.
      const out = startRefused(s, home);
      // Observed refusal: exit 3 (secrets.refused). A foreign agentRef surfaces as PERSISTENCE_FAILED
      // naming SECRETS_CORRUPT; a foreign provider binding as PROVIDER_MISMATCH.
      assert.deepEqual([out.status, out.code], [3, code], out.stderr);
      assert.ok(out.message.includes(detail), out.stderr);
      assert.equal(out.stdout, ""); // nothing served over MCP
      assert.equal(signedLines(out.stderr).length, 0);
      assert.equal(readFileSync(file, "utf8"), tampered); // refused store is not rewritten
      const journalBefore = readFileSync(join(home, "payments.json"), "utf8"); // created empty by the first MCP
      assert.equal(JSON.parse(journalBefore).payments.length, 0); // no payment record, no bytes

      const ev = await s.evidence();
      assert.deepEqual([ev.settlements.length, ev.calls.verify.length, ev.calls.settle.length], [0, 0, 0]);
      const db = new DatabaseSync(s.dbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT state, payer FROM rentals WHERE rental_id = ?").get(rentalId) as any;
        assert.deepEqual([row.state, row.payer], ["HELD", payer1]);
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM payment_events").get() as any).n, 0);
      } finally {
        db.close();
      }
    });
  }
});
