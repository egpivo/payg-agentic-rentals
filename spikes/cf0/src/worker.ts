// CF-0 spike Worker (throwaway; local Miniflare only; MOCK only; no network).
// Two Durable Object classes:
//   RenterDO   - runs the UNCHANGED payment core (PaymentCoordinator, GuardedSigner, journal,
//                algokit encoding, node:crypto Ed25519) with the test fixtures' mock backend, plus
//                the ephemeral vs persisted MOCK key probe (questions 1, 3, 4).
//   SqlProbeDO - runs the UNCHANGED rental-server openDb()/migrate() against DO SQLite through a
//                DatabaseSync-shaped adapter, and probes .changes semantics (question 2).
import "./test-seed.ts";
import { DurableObject } from "cloudflare:workers";
import * as os from "node:os";
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  intent,
  MockChainEvidence,
  MockChainParams as FixtureChainParams,
  MockSignerAudit,
  MockSubmitter,
  makeCoordinator,
  NETWORK,
  PAYER,
  PROVIDER,
  policy,
} from "../../../apps/rental-mcp/test/payment-fixtures.ts";
import { Redactor, stderrLogger } from "../../../apps/rental-mcp/src/log.ts";
import { PersistentMockSigningBackend } from "./persistent-mock-signing.ts";
import {
  GuardedSigner,
  PaymentAuthority,
  PaymentCoordinator,
  PaymentJournal,
  registerJournalSecrets,
  MockSigningBackend,
  StaticPolicySource,
  testAddressOf, type SigningBackend, type SigningRequest } from "../../../apps/rental-mcp/src/payments/index.ts";
import { EphemeralMockSigningBackend } from "../../../apps/rental-mcp/src/runtime/mock-signing.ts";
import { SecretBox } from "../../../apps/composite-provider/src/secrets.ts";
import { openDb, SCHEMA_V1 } from "../../../apps/rental-server/src/db.ts";
import { registerStorage } from "./do-protected-file.ts";
import { lastStats, resetStats, setPragmaMapping, setSqlStorage } from "./do-sqlite-adapter.ts";

declare const __VARIANT__: "do" | "fs";

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2), {
    status,
    headers: { "content-type": "application/json" },
  });
const errInfo = (e: unknown) => ({ name: (e as Error)?.name, code: (e as any)?.code ?? null, message: String((e as Error)?.message ?? e) });

/** A signing backend that never returns for paymentIds starting with "hang-" (simulates a crash mid-sign). */
class HangingBackend implements SigningBackend {
  readonly id = "spike-hanging";
  constructor(private readonly inner: MockSigningBackend) {}
  sign(req: SigningRequest) {
    if (req.intent.paymentId.startsWith("hang-")) return new Promise<never>(() => {});
    return this.inner.sign(req);
  }
}

export class RenterDO extends DurableObject {
  readonly instanceId = randomBytes(6).toString("hex");
  private rig: ReturnType<typeof makeCoordinator> | null = null;
  private rig2: ReturnType<typeof makeCoordinator> | null = null;
  private readonly ephemeral = new EphemeralMockSigningBackend();
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as any);
    this.homeDir = __VARIANT__ === "fs" ? "/tmp/payg-home" : `renter:${ctx.id.toString()}`;
    for (const suffix of ["", "-crypto"]) registerStorage(`${this.homeDir}${suffix}`, ctx.storage as any);
  }
  private readonly homeDir: string;
  private home() {
    return this.homeDir;
  }
  private coordinator(which: 1 | 2 = 1) {
    const make = (sessionId: string) =>
      makeCoordinator({
        home: this.home(),
        backend: new HangingBackend(new MockSigningBackend()) as any,
        policySource: new StaticPolicySource(policy({ maxPerSession: "10000000", maxPerDay: "10000000" })),
        sessionId,
        syncDir: async () => {},
      });
    if (which === 1) return (this.rig ??= make("session-1"));
    return (this.rig2 ??= make("session-2"));
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/env") return json(this.env_());
      if (p === "/crypto") return json(await this.crypto_());
      if (p === "/pay") {
        const id = url.searchParams.get("id")!;
        const which = url.searchParams.get("coordinator") === "2" ? 2 : 1;
        const r = await this.coordinator(which).coordinator.pay(intent({ paymentId: id, requestId: `req-${id}`, rentalId: `rnt_${id}` }));
        return json({ ok: true, instanceId: this.instanceId, result: r });
      }
      if (p === "/record") {
        const id = url.searchParams.get("id")!;
        const d = await this.coordinator().journal.read();
        const rec = d.payments.find((x: any) => x.paymentId === id) ?? null;
        return json({
          instanceId: this.instanceId,
          pidNow: (globalThis as any).process?.pid ?? null,
          record: rec && { state: rec.state, signingClaim: rec.signingClaim, txId: (rec as any).txId ?? null, history: rec.history },
        });
      }
      if (p === "/recover") {
        const r = await this.coordinator().coordinator.recoverAll();
        return json({ instanceId: this.instanceId, recovered: r });
      }
      if (p === "/abort") {
        // Reset this Durable Object (simulates eviction / crash); storage is kept.
        this.ctx.abort("spike reset");
        return json({ aborted: true });
      }
      if (p === "/keys") return json(this.keys_(url.searchParams.get("sealKeyHex")!));
      if (p === "/renew-sim") return json(await this.renewSim_(url.searchParams.get("mode") as any, url.searchParams.get("step") as any, url.searchParams.get("sealKeyHex")!));
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ ok: false, instanceId: this.instanceId, error: errInfo(e) }, 500);
    }
  }

  private env_() {
    const proc = (globalThis as any).process;
    const tryCall = (f: () => unknown) => {
      try {
        return { ok: true, value: f() };
      } catch (e) {
        return { ok: false, error: errInfo(e) };
      }
    };
    return {
      instanceId: this.instanceId,
      typeofProcess: typeof proc,
      pid: tryCall(() => proc?.pid),
      typeofPid: typeof proc?.pid,
      hostname: tryCall(() => os.hostname()),
      typeofKill: typeof proc?.kill,
      killSelf0: tryCall(() => proc.kill(proc.pid, 0)),
      killOther0: tryCall(() => proc.kill(424242, 0)),
      pidWritable: tryCall(() => {
        const before = proc.pid;
        proc.pid = 777;
        const after = proc.pid;
        proc.pid = before;
        return { before, after };
      }),
      payer: PAYER,
    };
  }

  private async crypto_() {
    const out: Record<string, unknown> = {};
    // Ed25519 via node:crypto + algokit Address/encode (EphemeralMockSigningBackend, unchanged)
    out.ephemeralAddress = this.ephemeral.address;
    // Full payment core path: plan (algokit) -> GuardedSigner (HMAC authorization, Ed25519 sign + verify) -> journal
    const { coordinator, backend, submitter } = makeCoordinator({ home: `${this.home()}-crypto`, syncDir: async () => {} });
    const r = await coordinator.pay(intent({ paymentId: "pay-crypto-0001" }));
    out.payStatus = r;
    out.backendSignatures = (backend as any)?.signatures ?? (backend as any)?.producedFor?.length ?? null;
    out.submitted = submitter && (submitter as any).submits;
    // AES-256-GCM (composite SecretBox, unchanged)
    const box = new SecretBox(randomBytes(32));
    const sealed = box.seal("spike-plaintext", "aad-1");
    out.aesGcmRoundTrip = box.open(sealed, "aad-1") === "spike-plaintext";
    try {
      box.open(sealed, "aad-2");
      out.aesGcmWrongAadRejected = false;
    } catch {
      out.aesGcmWrongAadRejected = true;
    }
    out.sha256 = createHash("sha256").update("payg").digest("hex");
    out.hmac = createHmac("sha256", "k").update("payg").digest("hex");
    return out;
  }

  /**
   * Question 4, end to end inside workerd: "reserve" fixes the payer (as the provider stores
   * rentals.payer at reserve time); after a DO reset, "renew" pays for that stored payer through
   * the UNCHANGED PaymentCoordinator + GuardedSigner with either the ephemeral backend (new key per
   * instance) or the persisted one (same sealed seed).
   */
  private async renewSim_(mode: "ephemeral" | "persistent", step: "reserve" | "renew", sealKeyHex: string) {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS sim_reservation (mode TEXT PRIMARY KEY, payer TEXT NOT NULL)");
    const backend = mode === "ephemeral" ? this.ephemeral : new PersistentMockSigningBackend(this.persistentSeed(sealKeyHex));
    if (step === "reserve") {
      sql.exec("INSERT OR REPLACE INTO sim_reservation (mode, payer) VALUES (?, ?)", mode, backend.address);
      return { instanceId: this.instanceId, mode, reservedPayer: backend.address };
    }
    const payer = String(sql.exec("SELECT payer FROM sim_reservation WHERE mode = ?", mode).one().payer);
    const redactor = new Redactor();
    const lines: string[] = [];
    const log = stderrLogger(redactor, (l) => lines.push(l));
    const home = `${this.homeDir}-renew-${mode}`;
    registerStorage(home, this.ctx.storage as any);
    const journal = new PaymentJournal(home, PROVIDER, { onLoad: registerJournalSecrets(redactor), syncDir: async () => {} });
    const authority = new PaymentAuthority();
    const pol = new StaticPolicySource(policy());
    const signer = new GuardedSigner(backend, pol, authority.verifier(), () => 1_800_000_000);
    const coordinator = new PaymentCoordinator({
      journal,
      policy: pol,
      authority,
      signer,
      submitter: new MockSubmitter(),
      binding: { providerUrl: PROVIDER, network: NETWORK, payer },
      sessionId: "renew",
      nowSec: () => 1_800_000_000,
      log,
      redactor,
      signerAudit: new MockSignerAudit({ backend: null }),
      chainEvidence: new MockChainEvidence(),
      chain: new FixtureChainParams(),
    });
    try {
      const r = await coordinator.pay(intent({ paymentId: `pay-renew-${mode}`, payer }));
      return { instanceId: this.instanceId, mode, reservedPayer: payer, backendAddress: backend.address, ok: true, state: r.state, txId: r.txId };
    } catch (e) {
      return { instanceId: this.instanceId, mode, reservedPayer: payer, backendAddress: backend.address, ok: false, error: errInfo(e) };
    }
  }

  private persistentSeed(sealKeyHex: string): Buffer {
    const box = new SecretBox(Buffer.from(sealKeyHex, "hex"));
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS mock_key (id INTEGER PRIMARY KEY CHECK (id = 1), sealed TEXT NOT NULL)");
    const rows = sql.exec("SELECT sealed FROM mock_key WHERE id = 1").toArray();
    if (rows.length) return Buffer.from(box.open(String(rows[0].sealed), "renter-key"), "base64");
    const seed = randomBytes(32);
    sql.exec("INSERT INTO mock_key (id, sealed) VALUES (1, ?)", box.seal(seed.toString("base64"), "renter-key"));
    return seed;
  }

  /** Ephemeral (per instance) vs persisted (sealed in DO storage) MOCK key, question 4. */
  private keys_(sealKeyHex: string) {
    const box = new SecretBox(Buffer.from(sealKeyHex, "hex"));
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS mock_key (id INTEGER PRIMARY KEY CHECK (id = 1), sealed TEXT NOT NULL)");
    const rows = sql.exec("SELECT sealed FROM mock_key WHERE id = 1").toArray();
    let seed: Buffer;
    let created = false;
    if (rows.length === 0) {
      seed = randomBytes(32);
      sql.exec("INSERT INTO mock_key (id, sealed) VALUES (1, ?)", box.seal(seed.toString("base64"), "renter-key"));
      created = true;
    } else {
      seed = Buffer.from(box.open(String(rows[0].sealed), "renter-key"), "base64");
    }
    return {
      instanceId: this.instanceId,
      ephemeralAddress: this.ephemeral.address,
      persistentAddress: testAddressOf(seed),
      persistentCreated: created,
    };
  }
}

export class SqlProbeDO extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as any);
    setSqlStorage(ctx.storage);
  }
  async fetch(req: Request): Promise<Response> {
    setSqlStorage(this.ctx.storage); // per request: several DOs may share one isolate
    resetStats();
    const url = new URL(req.url);
    const sql = this.ctx.storage.sql;
    const run = (q: string, ...b: unknown[]) => {
      try {
        const c = sql.exec(q, ...b);
        const rows = c.toArray();
        return { ok: true, rows, rowsWritten: c.rowsWritten, rowsRead: c.rowsRead };
      } catch (e) {
        return { ok: false, error: errInfo(e) };
      }
    };
    const changes = () => (sql.exec("SELECT changes() AS n").one() as { n: number }).n;
    if (url.pathname === "/opendb-raw") {
      // The UNCHANGED openDb() with NO PRAGMA mapping: shows which statement DO SQLite refuses first.
      setPragmaMapping(false);
      try {
        openDb(":do:");
        return json({ ok: true });
      } catch (e) {
        return json({ ok: false, error: errInfo(e), stats: lastStats() });
      } finally {
        setPragmaMapping(true);
      }
    }
    if (url.pathname === "/opendb-with-v1-data") {
      // v1 schema with one rental + one payment_event row, version 1, then the UNCHANGED openDb():
      // migrate() v2 (ALTER TABLE ADD COLUMN, UPDATE) and v3 (rebuild + DROP TABLE + RENAME) on real rows.
      sql.exec(SCHEMA_V1);
      sql.exec("CREATE TABLE IF NOT EXISTS _schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
      sql.exec("INSERT INTO _schema (id, version) VALUES (1, 1)");
      sql.exec(
        "INSERT INTO rentals (rental_id, resource_id, exclusive, agent_ref, payer, duration_sec, amount, state, hold_until, renter_key_hash, idempotency_key, request_hash, created_at, updated_at) VALUES ('r9','dev-9',1,'agent','PAYER',60,'1','ACTIVE',0,'rk9','k9','rh',0,0)",
      );
      sql.exec(
        "INSERT INTO payment_events (payment_id, tx_id, rental_id, kind, payer, pay_to, asa_id, amount, network, first_valid, last_valid, status, evidence_source, payment_payload, created_at, updated_at) VALUES ('p9','TX9','r9','activation','PAYER','PAYTO','1','1','n',1,2,'confirmed','facilitator','signed-bytes',0,0)",
      );
      try {
        openDb(":do:");
        const row = sql.exec("SELECT payment_id, tx_id, evidence_source, payment_payload, settle_response FROM payment_events").toArray();
        const ver = sql.exec("SELECT version FROM _schema").toArray();
        const idx = sql.exec("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='payment_events' ORDER BY name").toArray();
        const mockOk = (() => {
          try {
            sql.exec("UPDATE payment_events SET evidence_source = 'mock' WHERE payment_id = 'p9'");
            return true;
          } catch (e) {
            return String(e);
          }
        })();
        return json({ ok: true, rowsAfter: row, versionAfter: ver, indexes: idx, mockLabelAccepted: mockOk });
      } catch (e) {
        return json({ ok: false, error: errInfo(e), stats: lastStats() });
      }
    }
    if (url.pathname === "/opendb") {
      // The UNCHANGED rental-server openDb(): PRAGMAs, SCHEMA_V1, migrate() v1->v3 (incl. table rebuild).
      try {
        openDb(":do:");
        return json({ ok: true, stats: lastStats() });
      } catch (e) {
        return json({ ok: false, error: errInfo(e), stats: lastStats() });
      }
    }
    if (url.pathname === "/probes") {
      const out: Record<string, unknown> = {};
      out.pragma_user_version = run("PRAGMA user_version");
      out.pragma_table_info = run("PRAGMA table_info(payment_events)");
      out.pragma_foreign_keys = run("PRAGMA foreign_keys");
      out.schema_version_table = run("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name");
      // FK enforcement: renewal for a missing rental
      out.fk_insert_orphan = run(
        "INSERT INTO renewals (renewal_id, rental_id, duration_sec, amount, quote_until, state, idempotency_key, created_at, updated_at) VALUES ('rn-x','missing',60,'1',0,'QUOTED','k',0,0)",
      );
      const now = 1_800_000_000;
      const ins = (id: string, res: string, state: string, key: string) =>
        run(
          "INSERT INTO rentals (rental_id, resource_id, exclusive, agent_ref, payer, duration_sec, amount, state, hold_until, renter_key_hash, idempotency_key, request_hash, created_at, updated_at) VALUES (?,?,1,'agent','PAYER',60,'1',?,?,?,?,'rh',?,?)",
          id,
          res,
          state,
          now + 60,
          `rk-${id}`,
          key,
          now,
          now,
        );
      out.insert_rental_1 = ins("r1", "dev-1", "HELD", "k1");
      out.insert_rental_2_same_exclusive_resource = ins("r2", "dev-1", "HELD", "k2"); // I1 partial unique index
      out.insert_rental_dup_pk = ins("r1", "dev-2", "HELD", "k3");
      // service.ts:759-761 activation claim: UPDATE rentals ... WHERE state='HELD'
      const a = run("UPDATE rentals SET state = 'SETTLING', updated_at = ? WHERE rental_id = ? AND state = 'HELD'", now, "r1");
      out.activation_claim_update = { ...a, changes: changes() };
      const a2 = run("UPDATE rentals SET state = 'SETTLING', updated_at = ? WHERE rental_id = ? AND state = 'HELD'", now, "r1");
      out.activation_claim_update_again = { ...a2, changes: changes() };
      // service.ts:973-975 access token rotation on a table with PK(token_hash) + UNIQUE(rental_id)
      run("UPDATE rentals SET state='ACTIVE' WHERE rental_id='r1'");
      run("INSERT INTO access_tokens (token_hash, rental_id, resource_id, issued_at) VALUES ('h0','r1','dev-1',?)", now);
      const t = run("UPDATE access_tokens SET token_hash = ?, issued_at = ? WHERE rental_id = ? AND revoked_at IS NULL", "h1", now + 1, "r1");
      out.token_rotate_update = { ...t, changes: changes() };
      const t0 = run("UPDATE access_tokens SET token_hash = ?, issued_at = ? WHERE rental_id = ? AND revoked_at IS NULL", "h2", now + 2, "nope");
      out.token_rotate_no_match = { ...t0, changes: changes() };
      // store.ts:593-599 INSERT OR IGNORE into a table with UNIQUE(rental_id, kind, component_key)
      run(
        "CREATE TABLE IF NOT EXISTS accounting_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, rental_id TEXT NOT NULL, kind TEXT NOT NULL, component_key TEXT NOT NULL DEFAULT '', role TEXT, amount TEXT NOT NULL, tx_id TEXT, detail TEXT, at INTEGER NOT NULL, UNIQUE (rental_id, kind, component_key))",
      );
      const acc = "INSERT OR IGNORE INTO accounting_entries (rental_id, kind, component_key, role, amount, tx_id, detail, at) VALUES (?,?,?,?,?,?,?,?)";
      const i1 = run(acc, "r1", "agency_loss", "c1", "role", "5", null, null, now);
      out.accounting_insert_new = { ...i1, changes: changes() };
      const i2 = run(acc, "r1", "agency_loss", "c1", "role", "5", null, null, now);
      out.accounting_insert_ignored = { ...i2, changes: changes() };
      // Transactions
      out.exec_begin = run("BEGIN IMMEDIATE");
      try {
        this.ctx.storage.transactionSync(() => {
          sql.exec("UPDATE rentals SET amount = '999' WHERE rental_id = 'r1'");
          throw new Error("rollback me");
        });
      } catch (e) {
        out.transactionSync_threw = errInfo(e);
      }
      out.transactionSync_rolled_back = run("SELECT amount FROM rentals WHERE rental_id = 'r1'");
      return json(out);
    }
    return json({ error: "not found" }, 404);
  }
}

export default {
  async fetch(req: Request, env: any): Promise<Response> {
    const url = new URL(req.url);
    const [, kind, name, ...rest] = url.pathname.split("/");
    const ns = kind === "renter" ? env.RENTER : kind === "sql" ? env.SQL : null;
    if (!ns || !name) return new Response("not found", { status: 404 });
    const stub = ns.get(ns.idFromName(name));
    return stub.fetch(new Request(`https://do/${rest.join("/")}${url.search}`, req));
  },
};

// keep SCHEMA_V1 referenced so tree-shaking does not hide a load-time failure of db.ts
(globalThis as any).__schemaLength = SCHEMA_V1.length;
