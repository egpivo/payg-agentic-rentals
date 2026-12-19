// Task 007.2 (Gate C2) multi-process smoke test: `launch-providers.ts` starts three providers
// (rental-server + device-sim each) as separate OS processes from config files. The providers'
// facilitator, algod and indexer URLs point at ONE local mock HTTP server started here, so no
// production code has a mock mode and nothing touches a live network. Readiness comes from the
// children's "listening" lines forwarded by the launcher; there are no fixed sleeps.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { serve } from "@hono/node-server";
import { ALGORAND_TESTNET } from "@payg/rental-domain";
import { ALGORAND_TESTNET_GENESIS_HASH } from "@x402/avm";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentPayload } from "@x402/core/types";
import { Hono } from "hono";
import { axferOf, FEE_PAYER, json, newKey, newRenterKey, privateTempDir, signFor, txIdOfPayload } from "./helpers.ts";

const REPO = resolve(import.meta.dirname, "../../..");
const LAUNCHER = join(REPO, "apps/rental-server/src/launch-providers.ts");
const SERVER_MAIN = join(REPO, "apps/rental-server/src/main.ts");
const NAMES = ["venue", "av", "livestream"] as const;
const SECRETS: Record<string, string> = {
  VENUE_PROVIDER_INTROSPECT_SECRET: "smoke-only-venue-secret-a1a1a1",
  AV_PROVIDER_INTROSPECT_SECRET: "smoke-only-av-secret-b2b2b2b2b2",
  LIVESTREAM_PROVIDER_INTROSPECT_SECRET: "smoke-only-live-secret-c3c3c3c3",
};

/** One local HTTP server standing in for facilitator + algod + indexer (TestNet genesis). */
async function startLocalNetwork() {
  const txs = new Map<string, Record<string, unknown>>();
  let round = 5000;
  const app = new Hono();
  // facilitator
  app.get("/supported", (c) =>
    c.json({
      kinds: [{ x402Version: 2, scheme: "exact", network: ALGORAND_TESTNET, extra: { feePayer: FEE_PAYER } }],
      extensions: [],
      signers: {},
    }),
  );
  app.post("/verify", async (c) => {
    const p = ((await c.req.json()) as { paymentPayload: PaymentPayload }).paymentPayload;
    return c.json({ isValid: true, payer: axferOf(p).sender });
  });
  app.post("/settle", async (c) => {
    const p = ((await c.req.json()) as { paymentPayload: PaymentPayload }).paymentPayload;
    const a = axferOf(p);
    const txId = txIdOfPayload(p);
    txs.set(txId, {
      id: txId,
      "tx-type": "axfer",
      "confirmed-round": ++round,
      "round-time": Math.floor(Date.now() / 1000),
      sender: a.sender,
      "asset-transfer-transaction": { receiver: a.receiver, "asset-id": Number(a.assetId), amount: Number(a.amount) },
    });
    return c.json({ success: true, transaction: txId, network: ALGORAND_TESTNET, payer: a.sender });
  });
  // algod
  app.get("/v2/transactions/params", (c) =>
    c.json({
      "consensus-version": "https://github.com/algorandfoundation/specs/tree/main",
      fee: 0,
      "genesis-hash": ALGORAND_TESTNET_GENESIS_HASH,
      "genesis-id": "testnet-v1.0",
      "last-round": round,
      "min-fee": 1000,
    }),
  );
  app.get("/v2/transactions/pending/:id", (c) => c.json({ message: "not found" }, 404));
  // indexer
  app.get("/health", (c) => c.json({ round, "is-migrating": false, "db-available": true }));
  app.get("/v2/blocks/:r", (c) => c.json({ round: Number(c.req.param("r")), "genesis-hash": ALGORAND_TESTNET_GENESIS_HASH }));
  app.get("/v2/transactions", (c) => {
    const t = txs.get(c.req.query("txid") ?? "");
    return c.json({ "current-round": round, transactions: t ? [t] : [] });
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as { port: number };
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** Collects a child's stdout lines and lets a test await a matching line (no polling, no sleeps). */
function lineWatcher(child: ChildProcess) {
  const lines: string[] = [];
  const waiters: { re: RegExp; from: number; resolve: (l: string) => void }[] = [];
  const check = () => {
    for (const w of [...waiters]) {
      const hit = lines.slice(w.from).find((l) => w.re.test(l));
      if (hit) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(hit);
      }
    }
  };
  for (const s of [child.stdout!, child.stderr!])
    createInterface({ input: s }).on("line", (l) => {
      lines.push(l);
      check();
    });
  const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  return {
    lines,
    exited,
    waitFor: (re: RegExp, from = 0) =>
      new Promise<string>((resolve, reject) => {
        waiters.push({ re, from, resolve });
        check();
        void exited.then(() => setImmediate(() => reject(new Error(`exited before ${re}; output:\n${lines.join("\n")}`))));
      }),
  };
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("providers:up launcher — three providers as separate OS processes (Gate C2)", () => {
  let net: Awaited<ReturnType<typeof startLocalNetwork>>;
  let launcher: ChildProcess;
  let watch: ReturnType<typeof lineWatcher>;
  let ready: {
    providerId: string;
    port: number;
    devicePort: number;
    payTo: string;
    dbPath: string;
    pids: { server: number; device: number };
  }[];
  const files: string[] = [];
  let childEnv: NodeJS.ProcessEnv;
  const byId = (id: string) => ready.find((r) => r.providerId === id)!;
  const allPids = () => [launcher.pid!, ...ready.flatMap((r) => [r.pids.server, r.pids.device])];

  before(async () => {
    net = await startLocalNetwork();
    const dir = privateTempDir("payg-c2up-");
    for (const n of NAMES) {
      const raw = JSON.parse(readFileSync(join(REPO, "config/providers", `${n}.example.json`), "utf8"));
      const f = join(dir, `${n}.json`);
      writeFileSync(f, JSON.stringify({ ...raw, port: await freePort(), device: { port: await freePort() }, dbPath: `./${n}.sqlite` }));
      files.push(f);
    }
    childEnv = { PATH: process.env.PATH, ...SECRETS, FACILITATOR_URL: net.url, ALGOD_URL: net.url, INDEXER_URL: net.url };
    launcher = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", "tsx", LAUNCHER, ...files], {
      cwd: REPO,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    watch = lineWatcher(launcher);
    ready = JSON.parse(await watch.waitFor(/"event":"providers.ready"/)).instances;
  });

  after(() => {
    if (launcher && launcher.exitCode === null) launcher.kill("SIGKILL");
    for (const r of ready ?? []) for (const pid of [r.pids.server, r.pids.device]) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    net?.close();
  });

  async function rent(providerId: string, resourceId: string) {
    const p = byId(providerId);
    const base = `http://127.0.0.1:${p.port}`;
    const who = newKey();
    const renterKey = newRenterKey();
    const key = { "X-Renter-Key": renterKey };
    const res = await fetch(
      `${base}/rentals`,
      json({ resourceId, durationSec: 300, payer: who.address, idempotencyKey: `up-${Math.random()}` }, key),
    );
    assert.equal(res.status, 201, providerId);
    const { rentalId } = (await res.json()) as { rentalId: string };
    const r402 = await fetch(`${base}/rentals/${rentalId}/activate`, { method: "POST", headers: key });
    assert.equal(r402.status, 402);
    const quotedPayTo = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED") as string).accepts[0].payTo;
    const s = await signFor(r402, who.keyB64, net.url);
    const act = await fetch(`${base}/rentals/${rentalId}/activate`, { method: "POST", headers: { ...key, "PAYMENT-SIGNATURE": s.header } });
    const body = (await act.json()) as { accessToken: string };
    assert.equal(act.status, 200, JSON.stringify(body));
    return { rentalId, key, quotedPayTo, accessToken: body.accessToken, base };
  }
  const operate = (providerId: string, resourceId: string, token: string, operation: string) =>
    fetch(`http://127.0.0.1:${byId(providerId).devicePort}/device/${resourceId}/operations`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ operation }),
    });

  let venueRental: Awaited<ReturnType<typeof rent>>;

  test("all six children are separate live processes with separate DBs; no secret in any process's argv", () => {
    assert.deepEqual(ready.map((r) => r.providerId).sort(), ["av-provider", "livestream-provider", "venue-provider"]);
    const pids = allPids();
    assert.equal(new Set(pids).size, 7);
    for (const pid of pids) assert.ok(isAlive(pid), `pid ${pid} alive`);
    assert.equal(new Set(ready.map((r) => r.dbPath)).size, 3);
    assert.equal(new Set(ready.map((r) => r.payTo)).size, 3);
    const args = execFileSync("ps", ["-o", "args=", "-p", pids.join(",")], { encoding: "utf8" });
    assert.ok(args.includes("main.ts"));
    for (const s of Object.values(SECRETS)) assert.ok(!args.includes(s), "secret in argv");
  });

  test("identical room-01 on two providers rented concurrently; each 402 pays its own payTo", async () => {
    const [v, a, l] = await Promise.all([
      rent("venue-provider", "room-01"),
      rent("av-provider", "room-01"),
      rent("livestream-provider", "stream-slot-01"),
    ]);
    assert.equal(v.quotedPayTo, byId("venue-provider").payTo);
    assert.equal(a.quotedPayTo, byId("av-provider").payTo);
    assert.equal(l.quotedPayTo, byId("livestream-provider").payTo);
    assert.equal((await operate("venue-provider", "room-01", v.accessToken, "unlock")).status, 200);
    assert.equal((await operate("av-provider", "room-01", a.accessToken, "power_on")).status, 200);
    assert.equal((await operate("livestream-provider", "stream-slot-01", l.accessToken, "start_stream")).status, 200);
    venueRental = v;

    // Cross-provider: tokens, rentals and credentials are rejected.
    const cross = await operate("av-provider", "room-01", v.accessToken, "power_on");
    assert.equal(cross.status, 403);
    const avBase = `http://127.0.0.1:${byId("av-provider").port}`;
    assert.equal((await fetch(`${avBase}/rentals/${v.rentalId}`, { headers: v.key })).status, 404);
    const badSecret = await fetch(
      `${avBase}/internal/introspect`,
      json({ token: v.accessToken, resourceId: "room-01" }, { "X-Introspect-Secret": SECRETS.VENUE_PROVIDER_INTROSPECT_SECRET }),
    );
    assert.equal(badSecret.status, 401);
  });

  test("restart one provider's server process: its rental persists in its own DB; others unaffected", async () => {
    const venue = byId("venue-provider");
    const mark = watch.lines.length;
    process.kill(venue.pids.server, "SIGTERM");
    await watch.waitFor(/"event":"provider.exit".*"providerId":"venue-provider".*"role":"server"/, mark);
    assert.ok(!isAlive(venue.pids.server));
    // Others keep serving while venue's server is down.
    assert.equal((await fetch(`http://127.0.0.1:${byId("av-provider").port}/resources`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${byId("livestream-provider").port}/resources`)).status, 200);
    assert.equal(launcher.exitCode, null);

    // Restart venue's server from the same config (same DB file) as a new process.
    const again = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", "tsx", SERVER_MAIN], {
      cwd: REPO,
      env: { ...childEnv, PROVIDER_CONFIG: files[0] },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const w2 = lineWatcher(again);
    try {
      await w2.waitFor(/"event":"server.start"/);
      const v = (await (await fetch(`${venueRental.base}/rentals/${venueRental.rentalId}`, { headers: venueRental.key })).json()) as {
        state: string;
      };
      assert.equal(v.state, "ACTIVE");
      // The still-running venue device accepts the pre-restart token via the restarted server.
      assert.equal((await operate("venue-provider", "room-01", venueRental.accessToken, "unlock")).status, 200);
    } finally {
      again.kill("SIGTERM");
      await w2.exited;
    }
    for (const s of Object.values(SECRETS)) assert.ok(!w2.lines.join("\n").includes(s), "secret in restarted server log");
  });

  test("SIGTERM stops every child (no orphans); logs contain no secret; DBs hold only their own rentals", async () => {
    const pids = allPids();
    launcher.kill("SIGTERM");
    assert.equal(await watch.exited, 0);
    assert.ok(watch.lines.some((l) => l.includes('"event":"providers.stopped"')));
    for (const pid of pids) assert.ok(!isAlive(pid), `pid ${pid} still running`);
    const log = watch.lines.join("\n");
    for (const s of Object.values(SECRETS)) assert.ok(!log.includes(s), "secret in launcher output");

    const rentalsIn = (f: string) => {
      const db = new DatabaseSync(f, { readOnly: true });
      try {
        return (db.prepare("SELECT rental_id FROM rentals").all() as { rental_id: string }[]).map((r) => r.rental_id);
      } finally {
        db.close();
      }
    };
    assert.ok(rentalsIn(byId("venue-provider").dbPath).includes(venueRental.rentalId));
    assert.ok(!rentalsIn(byId("av-provider").dbPath).includes(venueRental.rentalId));
    assert.ok(!rentalsIn(byId("livestream-provider").dbPath).includes(venueRental.rentalId));
  });
});
