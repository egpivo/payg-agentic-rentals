// RenterDO (Task 015 CF-4, design §3.1, §3.4, §3.5, §3.6; D-2 decided with conditions, D-13(a)).
// One instance per renter identity `<tenant>/<profile>`. It holds the WHOLE MCP tool layer and the
// payment runtime of that renter: createMcpServer(...) (unchanged server.ts), RentalAgent,
// RentalReader, RentalLifecycle, PaymentCoordinator, GuardedSigner, PaymentJournal, SecretsStore,
// the fixed MOCK policy and the sealed MOCK key. It is the ONLY place where a PaymentCoordinator or
// GuardedSigner is constructed in any Workers build (D-2 condition 3: exactly one coordinator per
// renter; a test scans the sources and counts instances).
//
// - MOCK only (D-2 condition 1): any live/TestNet/settlement-URL setting, or a missing/short
//   RENTER_SEAL_SECRET (condition 2), refuses the DO at construction: nothing is written, no key is
//   generated, every call answers with the refusal code. The bundle has no live/keystore/unlock code
//   (build.ts aliases; bundle scan test) and the fetch guard refuses every URL fetch; the only
//   outbound path is the ROUTER binding through this renter's tenantConfinedFetch.
// - Storage: DO SQLite. `ProtectedJsonFile` is the DO implementation (do-protected-file.ts, swapped in
//   at bundle time), bound to a home that includes a per-incarnation id, so after a reset or an idle
//   deletion nothing still in memory can write into the new, empty identity.
// - The MOCK key (design §3.4): PersistentMockSigningBackend, sealed with
//   HKDF(RENTER_SEAL_SECRET, `<tenant>/<profile>`), additional data = the renter id. Generated on
//   first use of a `demo` renter, refused (MOCK_KEY_LOST) if the renter still has records that name
//   an earlier payer. `readonly` renters have no key and no payment runtime.
// - Startup and recovery (design §3.1): only local work happens before a call is served (schema,
//   journal and secrets load). Network recovery (provider reachability, recoverPending, the
//   coordinator's recoverAll) is a gated step outside blockConcurrencyWhile, run by the first tool
//   call or the alarm; until it succeeds every tool call answers the retryable RECOVERING. A failed
//   recovery never resets the DO.
// - Scopes per call (design §3.1): the caller passes the capability of THIS call; the tool list is
//   built from it, and a write tool called with read capability is refused (READ_ONLY).
// - `reset` (D-13(a), §3.5): deletes all storage (sealed key, journal, secrets, policy) and drops the
//   in-memory runtime. Idle deletion (alarms.ts) does the same after IDLE_TTL_MS without pending work.

import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { randomBytes } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ALGORAND_TESTNET, USDC_TESTNET_ASA } from "@payg/rental-domain";
import topo from "../../../../config/demo/d2-topology.json" with { type: "json" };
import { Redactor, stderrLogger } from "../../../rental-mcp/src/log.ts";
import { ProviderClient } from "../../../rental-mcp/src/provider-client.ts";
import { type RentalCategory, RentalReader } from "../../../rental-mcp/src/read-tools.ts";
import { RentalAgent, ToolError } from "../../../rental-mcp/src/reservations.ts";
import { createHostedMockPaymentRuntime, type HostedMockRuntime } from "../../../rental-mcp/src/runtime/hosted-mock-runtime.ts";
import { EphemeralMockSigningBackend } from "../../../rental-mcp/src/runtime/mock-signing.ts";
import { MockKeyError, PersistentMockSigningBackend, type SealedKeySlot } from "../../../rental-mcp/src/runtime/persistent-mock-signing.ts";
import { SecretsStore } from "../../../rental-mcp/src/secrets-store.ts";
import { createMcpServer, modeMarkerOf } from "../../../rental-mcp/src/server.ts";
import { AlarmScheduler, alarmConfig } from "../alarms.ts";
import { dumpTables } from "../debug.ts";
import { DoSqlPort } from "../do-sql-port.ts";
import { assertMockOnlyEnv } from "../fetch-guard.ts";
import { canonicalUrl, type FetchFn, tenantConfinedFetch } from "../identity.ts";
import { claimName, INSTANCE_DDL } from "../instance-name.ts";
import { COMPOSITES } from "../topology.ts";
import { PROTECTED_FILES_DDL, ProtectedJsonFile, registerDoHome, StoreError, unregisterDoHome } from "./do-protected-file.ts";
import type { McpEnv } from "./env.ts";
import { FilePolicySource, PaymentJournal, registerJournalSecrets, SpendingPolicy } from "./payments-mock.ts";
import {
  assertHostedMcpMockOnly,
  type Capability,
  type Profile,
  parseRenterName,
  RenterRefusedError,
  renterSealAad,
  renterSealKey,
  requireRenterSealSecret,
} from "./renter-identity.ts";
import { isRequest, RpcBridgeTransport } from "./rpc-bridge.ts";

/** The customer-facing provider of every renter (D2 topology: Composite A). */
export const CUSTOMER_PROVIDER_ID = topo.customer.composite;
const TIMEOUT_MS = 30_000;

const MOCK_KEY_DDL =
  "CREATE TABLE IF NOT EXISTS renter_mock_key (id INTEGER PRIMARY KEY CHECK (id = 1), sealed TEXT NOT NULL, address TEXT NOT NULL, created_at INTEGER NOT NULL)";
const META_DDL =
  "CREATE TABLE IF NOT EXISTS renter_meta (id INTEGER PRIMARY KEY CHECK (id = 1), incarnation TEXT NOT NULL, created_at INTEGER NOT NULL)";

/** Tools that exist only with the `reserve` capability (computed from server.ts, not hard-coded). */
let writeToolNames: Set<string> | null = null;

/** CF-5: one dashboard API read (validated by payg-dashboard and again by DashboardApi). */
export type DashboardReadRoute =
  | { kind: "rentals"; category?: string; cursor?: string; limit?: number }
  | { kind: "composition"; rentalId: string }
  | { kind: "payments"; rentalId: string }
  | { kind: "policy" };

/** Result of one forwarded JSON-RPC message (structured-cloneable over RPC). */
export type HandleResult =
  { ok: true; response: Record<string, unknown> | null } | { ok: false; status: number; code: string; message: string };

/** The MOCK spending policy every hosted renter gets (design §3.5). No tool or scope can change it. */
export function fixedMockPolicy(providerUrl: string): SpendingPolicy {
  const a = COMPOSITES.get(CUSTOMER_PROVIDER_ID);
  if (!a) throw new Error("customer composite missing from the bundled topology");
  return SpendingPolicy.parse({
    version: 1,
    ...topo.customer.policy,
    allowedProviders: [providerUrl],
    allowedRecipients: [a.cfg.payTo],
    allowedAssets: [{ network: ALGORAND_TESTNET, asaId: USDC_TESTNET_ASA }],
    allowedNetworks: [ALGORAND_TESTNET],
  });
}

interface Wired {
  renter: string;
  tenant: string;
  profile: Profile;
  home: string;
  redactor: Redactor;
  agent: RentalAgent;
  runtime: HostedMockRuntime | null;
  servers: Partial<Record<Capability, { server: McpServer; bridge: RpcBridgeTransport }>>;
  reader: RentalReader;
}

/** Test-build-only switches (compiled out of deployable bundles). */
interface TestControls {
  providerDown: boolean;
  holdNextSign: boolean;
  signHeld: boolean;
  releaseSign: (() => void) | null;
  logs: string[];
}

const coordinatorsInIsolate = new Map<string, number>();

export class RenterDO extends DurableObject<McpEnv> {
  private readonly db: DoSqlPort;
  private readonly alarms: AlarmScheduler | null = null;
  private readonly refusal: { code: string; message: string } | null = null;
  /** Random per DO instance (an eviction or reset gives a new one); diagnostics and the claim session id. */
  private readonly instanceId: string;
  private schemaReady = false;
  private wired: Wired | null = null;
  private recovered = false;
  private recovering: Promise<void> | null = null;
  /** Coordinators this instance built (D-2 condition 3 evidence; at most one). */
  coordinatorsBuilt = 0;
  // Test-build only: folded to `null` (and the field names dropped) in a deployable bundle.
  private readonly test: TestControls = (__PAYG_TEST_BUILD__
    ? { providerDown: false, holdNextSign: false, signHeld: false, releaseSign: null, logs: [] }
    : null) as unknown as TestControls;

  constructor(ctx: DurableObjectState, env: McpEnv) {
    super(ctx, env);
    this.db = new DoSqlPort(ctx.storage);
    this.instanceId = randomBytes(8).toString("hex");
    try {
      // D-2 condition 1 and 2: fail closed before anything is stored or generated.
      assertMockOnlyEnv(env);
      assertHostedMcpMockOnly(env);
      requireRenterSealSecret(env.RENTER_SEAL_SECRET);
      this.alarms = new AlarmScheduler(ctx.storage, this.db, alarmConfig(env));
    } catch (e) {
      this.refusal = {
        code: (e as { code?: string }).code ?? "CONFIG_INVALID",
        message: "the hosted MCP refused its configuration (MOCK only; see the design, section 3.6)",
      };
      return;
    }
    void ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  /** Local work only (design §3.1): schema, no network. */
  private ensureSchema() {
    if (this.schemaReady || this.refusal) return;
    this.db.exec(INSTANCE_DDL);
    this.db.exec(PROTECTED_FILES_DDL);
    this.db.exec(MOCK_KEY_DDL);
    this.db.exec(META_DDL);
    this.alarms!.init();
    this.schemaReady = true;
  }

  private log(redactor: Redactor) {
    return stderrLogger(redactor, (line) => {
      console.log(line.trimEnd());
      if (__PAYG_TEST_BUILD__) {
        this.test.logs.push(line);
        if (this.test.logs.length > 2000) this.test.logs.shift();
      }
    });
  }

  private incarnation(): string {
    const row = this.db.prepare("SELECT incarnation FROM renter_meta WHERE id = 1").get();
    if (row) return String(row.incarnation);
    const inc = randomBytes(12).toString("hex");
    this.db.prepare("INSERT INTO renter_meta (id, incarnation, created_at) VALUES (1, ?, ?)").run(inc, Date.now());
    return inc;
  }

  private confinedFetch(tenant: string): FetchFn {
    const inner = tenantConfinedFetch(tenant, (input, init) => this.env.ROUTER.fetch(input, init));
    if (__PAYG_TEST_BUILD__) {
      return async (input, init) => {
        if (this.test.providerDown) throw new TypeError("test: provider unreachable");
        return inner(input, init);
      };
    }
    return inner;
  }

  /** The sealed-key row (one per DO). Never holds plaintext. */
  private keySlot(): SealedKeySlot {
    return {
      read: () => {
        const r = this.db.prepare("SELECT sealed FROM renter_mock_key WHERE id = 1").get();
        return r ? String(r.sealed) : null;
      },
      write: (sealed) => {
        this.db.prepare("INSERT INTO renter_mock_key (id, sealed, address, created_at) VALUES (1, ?, '', ?)").run(sealed, Date.now());
      },
    };
  }

  /** design §3.4: a new key only for a renter with no records left (a lost key is never replaced silently). */
  private assertNoRecords() {
    for (const name of ["secrets", "payments"]) {
      const r = this.db.prepare("SELECT json FROM payg_protected_files WHERE name = ?").get(name);
      if (!r) continue;
      const d = JSON.parse(String(r.json)) as { reservations?: unknown[]; payments?: unknown[] };
      if ((d.reservations?.length ?? 0) > 0 || (d.payments?.length ?? 0) > 0)
        throw new MockKeyError("MOCK_KEY_LOST", "the MOCK key is missing but the renter still has records; reset the sandbox");
    }
  }

  /** Build the renter's runtime (local only: storage reads/writes, no network). */
  private async wire(renter: string): Promise<Wired> {
    if (this.wired) {
      if (this.wired.renter !== renter) throw Object.assign(new Error("DO name mismatch"), { code: "DO_NAME_MISMATCH" });
      return this.wired;
    }
    const id = parseRenterName(renter);
    if (!id) throw Object.assign(new Error("invalid renter"), { code: "BAD_REQUEST" });
    claimName(this.db, renter);
    // Per incarnation (a reset or idle deletion starts a new one) AND per DO instance: an evicted
    // instance can leave its registration behind in a reused isolate (measured), and must never share
    // a home with its successor.
    const home = `durable-object:renter/${renter}/${this.incarnation()}/${this.instanceId}`;
    registerDoHome(home, this.db);
    const providerUrl = canonicalUrl(id.tenant, "p", CUSTOMER_PROVIDER_ID);
    const fetchImpl = this.confinedFetch(id.tenant) as typeof fetch;
    const redactor = new Redactor();
    const log = this.log(redactor);
    const store = new SecretsStore(home, providerUrl, { onLoad: RentalAgent.registerAll(redactor) });
    let runtime: HostedMockRuntime | null = null;
    if (id.profile === "demo") {
      // Fixed MOCK policy, written once through the policy schema (design §3.5); never by a tool.
      const policyFile = new ProtectedJsonFile<SpendingPolicy>(home, "policy", {
        label: "policy file",
        create: () => fixedMockPolicy(providerUrl),
        encode: (p) => SpendingPolicy.parse(p),
        decode: (raw) => SpendingPolicy.parse(raw),
      });
      await policyFile.read();
      const backend = this.signingBackend(renter, redactor);
      runtime = createHostedMockPaymentRuntime({
        home,
        providerUrl,
        deviceUrl: providerUrl,
        store,
        backend,
        fetchImpl,
        timeoutMs: TIMEOUT_MS,
        sessionId: `renter-do-${this.instanceId}`,
        log,
        redactor,
      });
      this.coordinatorsBuilt++;
      coordinatorsInIsolate.set(renter, (coordinatorsInIsolate.get(renter) ?? 0) + 1);
    }
    const capability: Capability = runtime ? "reserve" : "readonly";
    const agent = new RentalAgent(
      new ProviderClient(providerUrl, TIMEOUT_MS, fetchImpl),
      store,
      { capability, payer: runtime?.payer ?? null, paymentMode: "mock" },
      log,
      redactor,
    );
    // Local load before the first call is served (design §3.1): secrets and journal.
    await agent.open();
    const journal = runtime?.journal ?? new PaymentJournal(home, providerUrl, { onLoad: registerJournalSecrets(redactor) });
    await journal.read();
    const reader = new RentalReader({
      provider: new ProviderClient(providerUrl, TIMEOUT_MS, fetchImpl),
      store,
      journal,
      policy: new FilePolicySource(home),
      mode: "mock",
      capability,
      log,
    });
    this.wired = { renter, tenant: id.tenant, profile: id.profile, home, redactor, agent, runtime, servers: {}, reader };
    log.info("renter.started", { renter, instance: this.instanceId, payer: runtime?.payer ?? null, network: "service-bindings-only" });
    return this.wired;
  }

  private signingBackend(renter: string, redactor: Redactor) {
    let backend: PersistentMockSigningBackend | EphemeralMockSigningBackend;
    if (__PAYG_TEST_BUILD__ && this.env.TEST_EPHEMERAL_MOCK_KEY === "1") {
      // Negative control of design §3.4 only (test build): the ephemeral key of the Node runtime.
      backend = new EphemeralMockSigningBackend();
    } else {
      backend = new PersistentMockSigningBackend({
        slot: this.keySlot(),
        sealKey: renterSealKey(this.env.RENTER_SEAL_SECRET, renter),
        aad: renterSealAad(renter),
        redactor,
        beforeGenerate: () => this.assertNoRecords(),
      });
      this.db.prepare("UPDATE renter_mock_key SET address = ? WHERE id = 1").run(backend.address);
    }
    // Test build only (written as a positive branch so esbuild drops it from a deployable bundle):
    // park the next signature (reset-mid-sign drill).
    if (__PAYG_TEST_BUILD__) {
      const t = this.test;
      return {
        id: backend.id,
        address: backend.address,
        get signatures() {
          return backend.signatures;
        },
        async sign(req: Parameters<typeof backend.sign>[0]) {
          if (t.holdNextSign) {
            t.holdNextSign = false;
            t.signHeld = true;
            await new Promise<void>((r) => {
              t.releaseSign = r;
            });
            t.signHeld = false;
          }
          return backend.sign(req);
        },
      };
    }
    return backend;
  }

  private serverFor(w: Wired, capability: Capability) {
    const existing = w.servers[capability];
    if (existing) return existing;
    const log = this.log(w.redactor);
    const server = createMcpServer(w.agent, {
      reader: w.reader,
      capability,
      mode: "mock",
      log,
      redactor: w.redactor,
      lifecycle: capability === "reserve" ? w.runtime?.lifecycle : undefined,
    });
    const bridge = new RpcBridgeTransport();
    void server.connect(bridge);
    w.servers[capability] = { server, bridge };
    return w.servers[capability]!;
  }

  /** Names of the tools only the `reserve` capability registers (derived from server.ts). */
  private writeTools(w: Wired): Set<string> {
    if (writeToolNames) return writeToolNames;
    const names = (s: McpServer) => Object.keys((s as unknown as { _registeredTools: Record<string, unknown> })._registeredTools ?? {});
    if (!w.runtime) return new Set(["reserve_resource", "activate_rental", "operate_device", "release_rental"]);
    const ro = new Set(names(this.serverFor(w, "readonly").server));
    writeToolNames = new Set(names(this.serverFor(w, "reserve").server).filter((n) => !ro.has(n)));
    return writeToolNames;
  }

  /** Network recovery, gated (design §3.1). Shared by concurrent callers; retried on the next call or alarm. */
  private ensureRecovered(w: Wired): Promise<void> {
    if (this.recovered) return Promise.resolve();
    this.recovering ??= (async () => {
      const log = this.log(w.redactor);
      try {
        await w.agent.listResources(); // the provider binding is reachable
        if (w.runtime) {
          const r = await w.agent.recoverPending();
          if (r.stillPending.length > 0) throw new ToolError("RECOVERING", "reservations are still pending", true);
          const recovered = await w.runtime.coordinator.recoverAll();
          for (const p of recovered) log.info("payment.recovered", { paymentId: p.paymentId, state: p.state, txId: p.txId });
        }
        this.recovered = true;
        log.info("renter.recovered", { instance: this.instanceId });
      } catch (e) {
        log.warn("renter.recovery_failed", { code: (e as { code?: string }).code ?? "ERROR" });
        throw e;
      }
    })().finally(() => {
      this.recovering = null;
    });
    return this.recovering;
  }

  private envelope(w: Wired | null, id: unknown, code: string, message: string, retryable: boolean) {
    const env = { ok: false, mode: modeMarkerOf("mock"), code, message, retryable };
    const text = w ? w.redactor.redact(JSON.stringify(env)) : JSON.stringify(env);
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent: JSON.parse(text), isError: true } };
  }

  /** Pending work (design §1.6): open payments or pending reservations keep the DO alive and recovering. */
  private pending(): boolean {
    if (!this.schemaReady) return false;
    const read = (name: string) => {
      const r = this.db.prepare("SELECT json FROM payg_protected_files WHERE name = ?").get(name);
      return r ? (JSON.parse(String(r.json)) as Record<string, any>) : null;
    };
    const payments = (read("payments")?.payments ?? []) as { state: string }[];
    if (payments.some((p) => ["authorized", "signed", "submitted", "unknown"].includes(p.state))) return true;
    const reservations = (read("secrets")?.reservations ?? []) as { status: string }[];
    return reservations.some((r) => r.status === "pending");
  }

  private refused(): HandleResult {
    return { ok: false, status: 503, code: this.refusal!.code, message: this.refusal!.message };
  }

  /**
   * Run one JSON-RPC message from a session of `renter` with the capability of THIS call. Returns the
   * response (null for a notification).
   */
  async handle(renter: string, message: Record<string, unknown>, capability: Capability): Promise<HandleResult> {
    if (this.refusal) return this.refused();
    if (capability !== "readonly" && capability !== "reserve")
      return { ok: false, status: 403, code: "FORBIDDEN", message: "no rental scope" };
    this.ensureSchema();
    this.alarms!.touch();
    try {
      let w: Wired;
      try {
        w = await this.wire(renter);
      } catch (e) {
        const code = (e as { code?: string }).code ?? (e instanceof StoreError ? e.code : "RENTER_UNAVAILABLE");
        return { ok: false, status: code === "DO_NAME_MISMATCH" ? 409 : 503, code, message: "renter identity unavailable" };
      }
      const cap: Capability = w.profile === "readonly" ? "readonly" : capability;
      const { bridge } = this.serverFor(w, cap);
      if (!isRequest(message)) {
        bridge.notify(message);
        return { ok: true, response: null };
      }
      if (message.method === "tools/call") {
        const name = String((message.params as { name?: unknown } | undefined)?.name ?? "");
        if (cap === "readonly" && this.writeTools(w).has(name))
          return { ok: true, response: this.envelope(w, message.id, "READ_ONLY", "this session's scopes do not allow this tool", false) };
        try {
          await this.ensureRecovered(w);
        } catch {
          return {
            ok: true,
            response: this.envelope(w, message.id, "RECOVERING", "the renter is recovering open work; retry shortly", true),
          };
        }
      }
      return { ok: true, response: await bridge.request(message) };
    } finally {
      await this.alarms!.armAfterRequest(this.pending() || !this.recovered);
    }
  }

  /**
   * CF-5 (design §2.1, §3.1 "Dashboard reads", D-10(a)): does this renter identity exist? Read only:
   * a renter is created by its first MCP call, never by the dashboard.
   */
  async dashboardExists(renter: string): Promise<boolean> {
    if (this.refusal) return false;
    this.ensureSchema();
    const recorded = this.db.prepare("SELECT name FROM payg_do_instance").get();
    return recorded !== undefined && recorded !== null && String(recorded.name) === renter;
  }

  /**
   * CF-5: one GET of the dashboard API, answered by the SAME RentalReader the MCP read tools use, in
   * the same envelope as the Node dashboard (`{ok, mode, data}` / `{ok:false, mode, code, message,
   * retryable}`) and redacted with the renter's redactor. Read only: it never creates the renter (no
   * key, policy or records; RENTER_NOT_FOUND instead, like the Node dashboard's refusal without a
   * secrets store), never calls the coordinator, never runs recovery and is not activity for the
   * idle alarm.
   */
  async dashboardRead(renter: string, route: DashboardReadRoute): Promise<{ status: number; body: string }> {
    const mode = modeMarkerOf("mock");
    const fail = (status: number, code: string, message: string, retryable: boolean) => ({
      status,
      body: JSON.stringify({ ok: false, mode, code, message, retryable }),
    });
    if (this.refusal) return fail(503, this.refusal.code, this.refusal.message, false);
    if (!parseRenterName(renter)) return fail(400, "BAD_REQUEST", "invalid renter", false);
    this.ensureSchema();
    const recorded = this.db.prepare("SELECT name FROM payg_do_instance").get();
    if (!recorded) return fail(200, "RENTER_NOT_FOUND", "no rentals for this profile yet: use the MCP with this profile first", false);
    if (String(recorded.name) !== renter) return fail(409, "DO_NAME_MISMATCH", "renter identity mismatch", false);
    let w: Wired;
    try {
      w = await this.wire(renter);
    } catch (e) {
      const code = (e as { code?: string }).code ?? (e instanceof StoreError ? e.code : "RENTER_UNAVAILABLE");
      return fail(503, code, "renter identity unavailable", true);
    }
    const r = w.reader;
    const read = (): Promise<unknown> => {
      switch (route?.kind) {
        case "rentals":
          return r.listRentals({ category: route.category as RentalCategory | undefined, cursor: route.cursor, limit: route.limit });
        case "composition":
          return r.getComposition(String(route.rentalId));
        case "payments":
          return r.getPaymentEvidence(String(route.rentalId));
        case "policy":
          return r.getPolicy();
        default:
          return Promise.reject(new ToolError("BAD_REQUEST", "unknown dashboard route", false));
      }
    };
    let status = 200;
    let body: unknown;
    try {
      body = { ok: true, mode, data: await read() };
    } catch (e) {
      if (e instanceof ToolError) body = { ok: false, mode, code: e.code, message: e.message, retryable: e.retryable };
      else {
        this.log(w.redactor).warn("dashboard.internal_error", { error: (e as Error)?.name ?? "Error" });
        status = 500;
        body = { ok: false, mode, code: "INTERNAL", message: "internal error", retryable: true };
      }
    }
    return { status, body: w.redactor.redact(JSON.stringify(body)) };
  }

  /** The renter's public payer address (null for `readonly`). Never the key. */
  async payer(renter: string): Promise<string | null> {
    if (this.refusal) return null;
    this.ensureSchema();
    return (await this.wire(renter)).runtime?.payer ?? null;
  }

  private dropRuntime() {
    if (this.wired) unregisterDoHome(this.wired.home);
    this.wired = null;
    this.recovered = false;
    this.recovering = null;
  }

  /** D-13(a) `reset`: destroy the renter identity (sealed key, journal, secrets, policy, records). */
  async reset(renter: string): Promise<{ reset: boolean; code?: string }> {
    if (this.refusal) return { reset: false, code: this.refusal.code };
    this.ensureSchema();
    const recorded = this.db.prepare("SELECT name FROM payg_do_instance").get();
    if (recorded && String(recorded.name) !== renter) return { reset: false, code: "DO_NAME_MISMATCH" };
    this.dropRuntime();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schemaReady = false;
    console.log(JSON.stringify({ level: "info", event: "renter.reset", instance: this.instanceId }));
    return { reset: true };
  }

  async alarm(): Promise<void> {
    if (this.refusal) return;
    this.ensureSchema();
    const recorded = this.db.prepare("SELECT name FROM payg_do_instance").get();
    const pending = this.pending();
    if (recorded && pending) {
      try {
        await this.ensureRecovered(await this.wire(String(recorded.name)));
      } catch {
        // retried on the next call or alarm; never resets the DO
      }
    }
    const stillPending = this.pending();
    if (!stillPending && this.alarms!.idleDue()) {
      this.dropRuntime();
      await this.alarms!.deleteSelf();
      this.schemaReady = false;
      return;
    }
    await this.alarms!.rearm(stillPending);
  }
}

if (__PAYG_TEST_BUILD__) {
  // Test build only (design §5.1): compiled out of every deployable bundle.
  Object.assign(RenterDO.prototype, {
    dumpTables(this: any) {
      return dumpTables(this.ctx.storage);
    },
    alarmState(this: any) {
      this.ensureSchema();
      return this.alarms.state();
    },
    stats(this: any) {
      const w = this.wired;
      return {
        instanceId: this.instanceId,
        refusal: this.refusal?.code ?? null,
        coordinatorsBuilt: this.coordinatorsBuilt,
        coordinatorsInIsolate: w ? (coordinatorsInIsolate.get(w.renter) ?? 0) : 0,
        signatures: w?.runtime ? (w.runtime.backend as { signatures: number }).signatures : 0,
        payer: w?.runtime?.payer ?? null,
        recovered: this.recovered,
        signHeld: this.test.signHeld,
      };
    },
    holdNextSign(this: any) {
      this.test.holdNextSign = true;
      return true;
    },
    releaseSign(this: any) {
      const r = this.test.releaseSign;
      this.test.releaseSign = null;
      r?.();
      return r !== null;
    },
    setProviderDown(this: any, down: boolean) {
      this.test.providerDown = down === true;
      return this.test.providerDown;
    },
    logs(this: any) {
      return this.test.logs.slice();
    },
    evict(this: any) {
      this.ctx.abort("test reset");
    },
    async egress(this: any) {
      try {
        const r = await fetch("https://example.com/");
        return { refused: false, status: r.status };
      } catch (e) {
        return { refused: true, code: (e as { code?: string }).code ?? null };
      }
    },
  });
}

export { RenterRefusedError };
