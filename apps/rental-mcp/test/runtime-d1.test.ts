// Task 010.1 (Gate D1): the REAL MCP binary in PAYG_PAYMENT_MODE=mock, driven by a real MCP client
// over stdio, against a real rental-server process, a real device-sim process and the loopback
// mock facilitator process. Every process is a child on 127.0.0.1. No sleeps: readiness comes from
// each child's ready line. Also: startup refusals, and the loopback-only network guard.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { isLoopbackUrl, SettlementConfigError, settlementEndpoints } from "@payg/rental-server";
import { newKey } from "../../rental-server/test/helpers.ts";
import { startMockFacilitator } from "../src/runtime/mock-facilitator.ts";
import { guardConnect, isLoopbackTarget, loopbackOnlyFetch, NetworkRefused } from "../src/runtime/network-guard.ts";
import { call, MAIN, type McpProc, privateTempDir, ROOT, startMcp } from "./helpers.ts";

const NODE_ARGS = ["--no-warnings=ExperimentalWarning", "--import", "tsx"];
const SERVER_MAIN = join(ROOT, "apps/rental-server/src/main.ts");
const DEVICE_MAIN = join(ROOT, "apps/device-sim/src/main.ts");
const FACILITATOR_MAIN = join(ROOT, "apps/rental-mcp/src/runtime/mock-facilitator-main.ts");
const JOURNAL_CLI = join(ROOT, "apps/rental-mcp/src/cli/journal-inspect.ts");
const SECRET = "d1-introspect-secret-0123456789";
const NETWORK = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe";
const USDC = "10458941";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as { port: number };
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** A child process whose stdout/stderr lines can be awaited (no polling, no sleeps). */
function child(entry: string, env: Record<string, string>) {
  const c: ChildProcess = spawn(process.execPath, [...NODE_ARGS, entry], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: string[] = [];
  const waiters: { re: RegExp; resolve: (l: string) => void }[] = [];
  const check = () => {
    for (const w of [...waiters]) {
      const hit = lines.find((l) => w.re.test(l));
      if (hit) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(hit);
      }
    }
  };
  for (const s of [c.stdout!, c.stderr!])
    createInterface({ input: s }).on("line", (l) => {
      lines.push(l);
      check();
    });
  const exited = new Promise<number | null>((r) => c.once("exit", (code) => r(code)));
  return {
    lines,
    waitFor: (re: RegExp) =>
      new Promise<string>((resolve, reject) => {
        waiters.push({ re, resolve });
        check();
        void exited.then(() => setImmediate(() => reject(new Error(`${entry} exited before ${re}:\n${lines.join("\n")}`))));
      }),
    stop: async () => {
      if (c.exitCode === null && c.signalCode === null) {
        c.kill("SIGTERM");
        await exited;
      }
    },
  };
}

/** Run an entry point that must refuse to start: returns its exit code and the refusal code it logged. */
function refusal(entry: string, env: Record<string, string>) {
  const r = spawnSync(process.execPath, [...NODE_ARGS, entry], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", ...env },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  const line = `${r.stdout}\n${r.stderr}`.split("\n").find((l) => /"event":"config\.(invalid|refused)"/.test(l));
  return { status: r.status, code: line ? JSON.parse(line).code : null, out: `${r.stdout}${r.stderr}` };
}

describe("Gate D1: real MCP binary, mock payment mode, full lifecycle across processes", () => {
  const stops: (() => Promise<void>)[] = [];
  let fac: ReturnType<typeof child>;
  let facUrl: string;
  let providerUrl: string;
  let deviceUrl: string;
  let payTo: string;
  let dbPath: string;
  let evidenceFile: string;
  let home: string;
  let m: McpProc;

  before(async () => {
    const dir = privateTempDir("payg-d1-");
    evidenceFile = join(dir, "facilitator-evidence.jsonl");
    fac = child(FACILITATOR_MAIN, { MOCK_FACILITATOR_PORT: "0", MOCK_FACILITATOR_EVIDENCE: evidenceFile });
    stops.push(fac.stop);
    facUrl = JSON.parse(await fac.waitFor(/"event":"mock_facilitator\.start"/)).url;
    assert.ok(isLoopbackUrl(facUrl));

    payTo = newKey().address;
    dbPath = join(dir, "provider.sqlite");
    const port = await freePort();
    const server = child(SERVER_MAIN, {
      PROVIDER_ADDRESS: payTo,
      INTROSPECT_SECRET: SECRET,
      DB_PATH: dbPath,
      PORT: String(port),
      FACILITATOR_URL: facUrl,
      ALGOD_URL: facUrl,
      INDEXER_URL: facUrl,
    });
    stops.push(server.stop);
    await server.waitFor(/"event":"server\.start"/);
    providerUrl = `http://127.0.0.1:${port}`;

    const devPort = await freePort();
    const device = child(DEVICE_MAIN, { RENTAL_SERVER_URL: providerUrl, INTROSPECT_SECRET: SECRET, PORT: String(devPort) });
    stops.push(device.stop);
    await device.waitFor(/listening on/);
    deviceUrl = `http://127.0.0.1:${devPort}`;

    // Spending policy (owner-written file in the MCP home; never created automatically).
    home = join(dir, "mcp-home");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(
      join(home, "policy.json"),
      JSON.stringify({
        version: 1,
        maxPerTx: "100000",
        maxPerSession: "200000",
        maxPerDay: "200000",
        allowedProviders: [providerUrl],
        allowedRecipients: [payTo],
        allowedAssets: [{ network: NETWORK, asaId: USDC }],
        allowedNetworks: [NETWORK],
      }),
      { mode: 0o600 },
    );
    // The MCP child gets ONLY these variables (plus PATH): no facilitator/algod/indexer, no keystore.
    m = await startMcp({
      PAYG_PAYMENT_MODE: "mock",
      PAYG_PROVIDER_URL: providerUrl,
      PAYG_DEVICE_URL: deviceUrl,
      PAYG_MCP_HOME: home,
      PAYG_MCP_CAPABILITY: "reserve",
    });
    stops.push(() => m.close());
  });
  after(async () => {
    for (const s of stops.reverse()) await s().catch(() => undefined);
  });

  const signed = () =>
    m
      .stderr()
      .split("\n")
      .filter((l) => l.includes('"event":"mock_signer.signed"'));
  const evidence = async () => (await (await fetch(`${facUrl}/_mock/evidence`)).json()) as any;

  test("list_resources → reserve_resource → activate_rental → operate_device → release_rental", async () => {
    const tools = (await m.client.listTools()).tools.map((t) => t.name).sort();
    for (const t of ["activate_rental", "operate_device", "release_rental", "reserve_resource", "list_resources", "get_rental"])
      assert.ok(tools.includes(t), `missing tool ${t}: ${tools}`);
    const started = JSON.parse(
      m
        .stderr()
        .split("\n")
        .find((l) => l.includes('"event":"mcp.started"')) as string,
    );
    assert.deepEqual([started.paymentMode, started.network, started.lifecycleTools], ["mock", "loopback-only", true]);

    const list = await call(m, "list_resources");
    assert.equal(list.env.ok, true, list.text);
    const resourceId = list.env.data[0].resourceId as string;
    const operation = list.env.data[0].operations[0] as string;

    const r = await call(m, "reserve_resource", { requestId: "req-d1-000001", resourceId, durationSec: 300 });
    assert.equal(r.env.ok, true, r.text);
    const rentalId = r.env.data.rentalId as string;

    const a = await call(m, "activate_rental", { rentalId });
    assert.equal(a.env.ok, true, a.text);
    assert.equal(a.env.data.state, "ACTIVE");
    assert.equal(a.env.data.accessToken, "stored_locally");
    const txId = a.env.data.txId as string;
    assert.match(txId, /^[A-Z2-7]{52}$/);

    const op = await call(m, "operate_device", { rentalId, operation });
    assert.equal(op.env.ok, true, op.text);
    assert.equal(op.env.data.operation, operation);

    // Idempotent re-activation: no new signature, no new settlement.
    const again = await call(m, "activate_rental", { rentalId });
    assert.equal(again.env.data.replayed, true, again.text);

    const rel = await call(m, "release_rental", { rentalId });
    assert.equal(rel.env.ok, true, rel.text);
    const after = await call(m, "operate_device", { rentalId, operation });
    assert.equal(after.env.code, "RENTAL_NOT_ACTIVE");

    // Exactly one signature (MCP) and exactly one settlement (mock facilitator), same txId.
    assert.equal(signed().length, 1);
    assert.equal(JSON.parse(signed()[0]).txId, txId);
    const ev = await evidence();
    assert.equal(ev.settlements.length, 1);
    assert.equal(ev.settlements[0].txId, txId);
    assert.equal(ev.settlements[0].receiver, payTo);
    assert.equal(ev.calls.settle.length, 1);
    assert.equal(ev.calls.settle[0].success, true);
    assert.ok(ev.calls.verify.every((v: any) => v.isValid && v.txId === txId));
    const fileLines = readFileSync(evidenceFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(fileLines.filter((l) => l.kind === "settle").length, 1);

    // The MCP journal records the payment with its txId (inspected with the documented CLI).
    const j = spawnSync(process.execPath, [...NODE_ARGS, JOURNAL_CLI], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", PAYG_MCP_HOME: home, PAYG_PROVIDER_URL: providerUrl },
      encoding: "utf8",
    });
    assert.equal(j.status, 0, j.stderr);
    const journal = JSON.parse(j.stdout);
    assert.equal(journal.payments.length, 1);
    assert.equal(journal.mode, "MOCK"); // Task 011.0 mode marker
    const pay = journal.payments[0];
    assert.equal(pay.settlement, "mock");
    assert.deepEqual(
      [pay.rentalId, pay.state, pay.txId, pay.signerId, pay.recipient],
      [rentalId, "confirmed", txId, "mock-ephemeral", payTo],
    );
    assert.deepEqual(
      pay.history.map((h: any) => h.state),
      ["proposed", "authorized", "signed", "submitted", "confirmed"],
    );
    assert.ok(!j.stdout.includes("signedTxnB64"));

    // The provider holds confirmed (mock-ledger verified) evidence for that txId.
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT tx_id, status, evidence_source, payer FROM payment_events WHERE rental_id = ?")
        .all(rentalId) as any[];
      assert.equal(rows.length, 1);
      assert.deepEqual(
        [rows[0].tx_id, rows[0].status, rows[0].evidence_source, rows[0].payer],
        [txId, "confirmed", "mock", started.payer], // Task 011.0: mock settlement is labelled mock
      );
    } finally {
      db.close();
    }

    // Loopback only: the guard never had to refuse anything, and no secret reached stderr.
    assert.ok(!m.stderr().includes("network.refused"));
    const secrets = JSON.parse(readFileSync(join(home, "secrets.json"), "utf8"));
    for (const k of secrets.reservations.map((x: any) => x.renterKey)) assert.ok(!m.stderr().includes(k));
  });

  test("mock facilitator refuses an invalid payment (real verification, not a stub)", async () => {
    const res = await fetch(`${facUrl}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload: { x402Version: 2, accepted: { network: NETWORK }, payload: { paymentGroup: ["AAAA"], paymentIndex: 0 } },
        paymentRequirements: { network: NETWORK, payTo, asset: USDC, amount: "1" },
      }),
    });
    const body = (await res.json()) as any;
    assert.equal(body.isValid, false);
    assert.equal((await evidence()).settlements.length, 1); // unchanged
  });
});

describe("Gate D1: startup refusals", () => {
  const loopback = "http://127.0.0.1:9";
  test("MCP: PAYG_PAYMENT_MODE missing, invalid or live; non-loopback provider in mock mode", () => {
    const base = { PAYG_PROVIDER_URL: loopback, PAYG_MCP_HOME: join(privateTempDir("payg-d1r-"), "h") };
    const cases: [Record<string, string>, number, string][] = [
      [base, 2, "PAYMENT_MODE_REQUIRED"],
      [{ ...base, PAYG_PAYMENT_MODE: "" }, 2, "PAYMENT_MODE_REQUIRED"],
      [{ ...base, PAYG_PAYMENT_MODE: "Mock" }, 2, "PAYMENT_MODE_INVALID"],
      [{ ...base, PAYG_PAYMENT_MODE: "testnet" }, 2, "PAYMENT_MODE_INVALID"],
      [{ ...base, PAYG_PAYMENT_MODE: "live" }, 4, "LIVE_MODE_NOT_AUTHORIZED"],
      [{ ...base, PAYG_PAYMENT_MODE: "mock", PAYG_PROVIDER_URL: "https://provider.example.com" }, 2, "PROVIDER_NOT_LOOPBACK"],
      [{ ...base, PAYG_PAYMENT_MODE: "mock", PAYG_PROVIDER_URL: "https://10.0.0.5" }, 2, "PROVIDER_NOT_LOOPBACK"],
      [
        { ...base, PAYG_PAYMENT_MODE: "mock", PAYG_MCP_CAPABILITY: "reserve", PAYG_DEVICE_URL: "https://device.example.com" },
        2,
        "DEVICE_NOT_LOOPBACK",
      ],
    ];
    for (const [env, status, code] of cases) {
      const r = refusal(MAIN, env);
      assert.deepEqual([r.status, r.code], [status, code], `${JSON.stringify(env)}\n${r.out}`);
    }
  });

  test("rental-server: FACILITATOR_URL missing or non-loopback, live settlement flag", () => {
    const base = {
      PROVIDER_ADDRESS: newKey().address,
      INTROSPECT_SECRET: SECRET,
      DB_PATH: join(privateTempDir("payg-d1s-"), "x.sqlite"),
      PORT: "0",
    };
    const net = { FACILITATOR_URL: loopback, ALGOD_URL: loopback, INDEXER_URL: loopback };
    const cases: [Record<string, string>, string][] = [
      [{ ...base, ALGOD_URL: loopback, INDEXER_URL: loopback }, "FACILITATOR_URL_REQUIRED"],
      [{ ...base, ...net, FACILITATOR_URL: "https://facilitator.example.com" }, "FACILITATOR_URL_NOT_LOOPBACK"],
      [{ ...base, ...net, ALGOD_URL: "https://algod.example.com" }, "ALGOD_URL_NOT_LOOPBACK"],
      [{ ...base, FACILITATOR_URL: loopback, ALGOD_URL: loopback }, "INDEXER_URL_REQUIRED"],
      [{ ...base, ...net, PROVIDER_LIVE_SETTLEMENT: "1" }, "LIVE_MODE_NOT_AUTHORIZED"],
    ];
    for (const [env, code] of cases) {
      const r = refusal(SERVER_MAIN, env);
      assert.deepEqual([r.status, r.code], [2, code], `${JSON.stringify(env)}\n${r.out}`);
    }
  });

  test("settlementEndpoints: no defaults, loopback only", () => {
    const net = { FACILITATOR_URL: "http://127.0.0.1:1/", ALGOD_URL: "http://localhost:2", INDEXER_URL: "http://[::1]:3" };
    assert.deepEqual(settlementEndpoints(net), {
      mode: "mock",
      facilitatorUrl: "http://127.0.0.1:1",
      algodUrl: "http://localhost:2",
      indexerUrl: "http://[::1]:3",
    });
    for (const bad of [
      "https://facilitator.goplausible.xyz",
      "https://testnet-api.algonode.cloud",
      "http://10.1.1.1",
      "http://u:p@127.0.0.1",
      "nope",
    ])
      assert.throws(() => settlementEndpoints({ ...net, FACILITATOR_URL: bad }), SettlementConfigError, bad);
    assert.throws(() => settlementEndpoints({}), /FACILITATOR_URL is required/);
  });
});

describe("Gate D1: loopback-only network guard (no socket is ever opened here)", () => {
  test("loopbackOnlyFetch refuses non-loopback destinations without calling the real fetch", async () => {
    const seen: string[] = [];
    const refused: string[] = [];
    const inner = (async (input: any) => {
      seen.push(String(input));
      return new Response("{}");
    }) as typeof fetch;
    const f = loopbackOnlyFetch(inner, (h) => refused.push(h));
    for (const ok of ["http://127.0.0.1:1/x", "http://localhost:2/", "http://[::1]:3/", "http://127.5.6.7/"]) await f(ok);
    for (const bad of [
      "https://facilitator.goplausible.xyz/settle",
      "https://testnet-api.algonode.cloud/v2/status",
      "https://testnet-idx.algonode.cloud/health",
      "http://10.0.0.1/",
      "http://169.254.169.254/",
      "http://127.0.0.1.nip.io/",
      "file:///etc/passwd",
    ])
      await assert.rejects(f(bad), NetworkRefused, bad);
    assert.equal(seen.length, 4);
    assert.equal(refused.length, 7);
  });

  test("guardConnect refuses non-loopback TCP targets before the original connect runs", () => {
    const calls: unknown[][] = [];
    const g = guardConnect((...a: unknown[]) => calls.push(a));
    g({ host: "127.0.0.1", port: 1 });
    g({ host: "::1", port: 1 });
    g(8402, "localhost");
    g({ path: "/tmp/sock" });
    for (const bad of [[{ host: "93.184.216.34", port: 443 }], [443, "testnet-api.algonode.cloud"], [{ host: "10.0.0.2", port: 80 }]])
      assert.throws(() => g(...bad), NetworkRefused);
    assert.equal(calls.length, 4);
    assert.equal(isLoopbackTarget(""), false);
  });

  test("the in-process mock facilitator binds 127.0.0.1 only", async () => {
    const f = await startMockFacilitator({ port: 0 });
    try {
      assert.match(f.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await f.close();
    }
  });
});
