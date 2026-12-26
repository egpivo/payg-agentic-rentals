// CF-0 spike harness: `node --import tsx spikes/cf0/run.mjs` from the repo root.
// Local only: Miniflare (workerd) in-process, outbound network refused, MOCK only.
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { bundle } from "./build.mjs";
import { SCHEMA_V1 } from "../../apps/rental-server/src/db.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { startedAt: new Date().toISOString(), node: process.version };

async function start(variant) {
  const b = await bundle(variant);
  out[`bundle_${variant}`] = b;
  const outbound = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [
      {
        name: "cf0",
        modules: true,
        scriptPath: b.outfile,
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: { RENTER: { className: "RenterDO", useSQLite: true }, SQL: { className: "SqlProbeDO", useSQLite: true } },
        outboundService: (req) => {
          outbound.push(req.url);
          return new Response("spike: outbound network refused", { status: 599 });
        },
      },
    ],
  }));
  await mf.ready;
  const get = async (path, timeoutMs = 10_000) => {
    const t = sleep(timeoutMs).then(() => ({ timeout: true, path }));
    const f = mf
      .dispatchFetch(`http://spike${path}`)
      .then(async (r) => ({ status: r.status, body: JSON.parse(await r.text()) }))
      .catch((e) => ({ fetchError: String(e?.message ?? e) }));
    return Promise.race([f, t]);
  };
  return { mf, get, outbound };
}

// ---------------- variant "do": payment core with DO-backed storage shim
{
  const { mf, get, outbound } = await start("do");
  out.q1_env = await get("/renter/a/env");
  out.q1_crypto = await get("/renter/a/crypto");

  // Q3a: two sessions, same renter DO, same paymentId, concurrently -> one coordinator
  const [s1, s2] = await Promise.all([get("/renter/b/pay?id=pay-dup-0001"), get("/renter/b/pay?id=pay-dup-0001")]);
  out.q3_two_sessions_one_coordinator = { s1, s2, record: await get("/renter/b/record?id=pay-dup-0001") };

  // Q3b: B-1 hazard: a SECOND coordinator in the same DO (same pid/host) while the first is mid-sign
  get("/renter/c/pay?id=hang-0001", 60_000); // never returns
  await sleep(500);
  out.q3_second_coordinator = {
    claimWhileSigning: await get("/renter/c/record?id=hang-0001"),
    secondCoordinatorPay: await get("/renter/c/pay?id=hang-0001&coordinator=2", 3_000),
    firstCoordinatorSecondCall: await get("/renter/c/pay?id=hang-0001", 1_500),
  };

  // Q3c: crash mid-sign, then DO reset (eviction), then recovery in the new instance
  get("/renter/d/pay?id=hang-0002", 60_000);
  await sleep(500);
  const before = await get("/renter/d/record?id=hang-0002");
  const envBefore = await get("/renter/d/env");
  const abort = await get("/renter/d/abort");
  await sleep(200);
  const envAfter = await get("/renter/d/env");
  const recovered = await get("/renter/d/recover", 10_000);
  const after = await get("/renter/d/record?id=hang-0002");
  const payAfterReset = await get("/renter/d/pay?id=hang-0002", 3_000);
  out.q3_reset_mid_sign = { before, envBefore, abort, envAfter, recovered, after, payAfterReset };

  // Q4: ephemeral vs persisted (sealed) MOCK key across a DO reset
  const sealKeyHex = randomBytes(32).toString("hex"); // random, in-memory, test only
  const k1 = await get(`/renter/e/keys?sealKeyHex=${sealKeyHex}`);
  await get("/renter/e/abort");
  await sleep(200);
  const k2 = await get(`/renter/e/keys?sealKeyHex=${sealKeyHex}`);
  out.q4_keys_across_reset = {
    k1,
    k2,
    ephemeralChanged: k1.body?.ephemeralAddress !== k2.body?.ephemeralAddress,
    persistentStable: k1.body?.persistentAddress === k2.body?.persistentAddress,
    instanceChanged: k1.body?.instanceId !== k2.body?.instanceId,
  };

  // Q4 end to end: reserve -> DO reset -> renew, ephemeral vs persisted key
  const sim = {};
  for (const mode of ["ephemeral", "persistent"]) {
    const reserve = await get(`/renter/s-${mode}/renew-sim?mode=${mode}&step=reserve&sealKeyHex=${sealKeyHex}`);
    await get(`/renter/s-${mode}/abort`);
    await sleep(200);
    const renew = await get(`/renter/s-${mode}/renew-sim?mode=${mode}&step=renew&sealKeyHex=${sealKeyHex}`);
    sim[mode] = { reserve: reserve.body, renew: renew.body };
  }
  out.q4_renew_after_reset = sim;

  // Q2: unchanged openDb()/migrate() on DO SQLite, then .changes probes
  out.q2_opendb_raw = await get("/sql/raw/opendb-raw");
  out.q2_opendb = await get("/sql/q/opendb");
  out.q2_opendb_with_v1_data = await get("/sql/v1/opendb-with-v1-data");
  out.q2_probes = await get("/sql/q/probes");
  out.outbound_do = outbound;
  await mf.dispose();
}

// ---------------- variant "fs": payment core with the UNCHANGED file store on workerd's node:fs
{
  const { mf, get, outbound } = await start("fs");
  out.fs_env = await get("/renter/f/env");
  out.fs_pay = await get("/renter/f/pay?id=pay-fs-0001");
  out.fs_record = await get("/renter/f/record?id=pay-fs-0001");
  out.outbound_fs = outbound;
  await mf.dispose();
}

// ---------------- Node reference for Q2 (node:sqlite, same statements)
{
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA_V1);
  const now = 1_800_000_000;
  db.prepare(
    "INSERT INTO rentals (rental_id, resource_id, exclusive, agent_ref, payer, duration_sec, amount, state, hold_until, renter_key_hash, idempotency_key, request_hash, created_at, updated_at) VALUES ('r1','dev-1',1,'agent','PAYER',60,'1','ACTIVE',?,'rk-r1','k1','rh',?,?)",
  ).run(now + 60, now, now);
  db.prepare("INSERT INTO access_tokens (token_hash, rental_id, resource_id, issued_at) VALUES ('h0','r1','dev-1',?)").run(now);
  const t = db.prepare("UPDATE access_tokens SET token_hash = ?, issued_at = ? WHERE rental_id = ? AND revoked_at IS NULL").run("h1", now + 1, "r1");
  db.exec(
    "CREATE TABLE accounting_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, rental_id TEXT NOT NULL, kind TEXT NOT NULL, component_key TEXT NOT NULL DEFAULT '', role TEXT, amount TEXT NOT NULL, tx_id TEXT, detail TEXT, at INTEGER NOT NULL, UNIQUE (rental_id, kind, component_key))",
  );
  const acc = db.prepare("INSERT OR IGNORE INTO accounting_entries (rental_id, kind, component_key, role, amount, tx_id, detail, at) VALUES (?,?,?,?,?,?,?,?)");
  const i1 = acc.run("r1", "agency_loss", "c1", "role", "5", null, null, now);
  const i2 = acc.run("r1", "agency_loss", "c1", "role", "5", null, null, now);
  let dup;
  try {
    db.prepare(
      "INSERT INTO rentals (rental_id, resource_id, exclusive, agent_ref, payer, duration_sec, amount, state, hold_until, renter_key_hash, idempotency_key, request_hash, created_at, updated_at) VALUES ('r1','dev-2',1,'a','P',60,'1','HELD',0,'x','k9','rh',0,0)",
    ).run();
  } catch (e) {
    dup = e.message;
  }
  out.q2_node_reference = { token_rotate_changes: Number(t.changes), accounting_new_changes: Number(i1.changes), accounting_ignored_changes: Number(i2.changes), dup_pk_message: dup };
}

writeFileSync(new URL("./results.json", import.meta.url), `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out, null, 2));
process.exit(0);
