// MOCK demo renter of payg-staging (Task 015 CF-6W follow-up, docs/operations/cf6w-workers-deploy.md §1).
// Without the remote MCP nothing could create a rental, so the dashboard answered RENTER_NOT_FOUND.
// DemoRenterDO is a MOCK-only stand-in for one customer. It plays the customer side of the ordinary
// rental protocol against the providers already deployed in this script, and answers the dashboard's
// GET API from what it reserved.
//
// - Only in MOCK staging with PAYG_DEMO_DATA=1 (assertStagingEnv, checked again in the constructor:
//   any other configuration refuses every call and nothing is stored or seeded).
// - Public view (PAYG_PUBLIC_DEMO=1): owner-side reads publish a sanitized snapshot (public-view.ts);
//   `publicRead(route)` only SELECTs it (no seeding, no provider call, no write).
// - Trigger: lazy. The first dashboard read on an empty DO stores the plan and arms this DO's own
//   alarm. The alarm runs the plan. There is no HTTP route or write API: the DO has no fetch handler
//   and two RPC methods, `read(route)` and `publicRead(route)`, which only the GET-only front calls.
//   There is no cron trigger.
// - Idempotent: one DO (name "demo") for one fixed demo tenant. Each step is persisted before the next
//   one starts, so a retried alarm resumes where it stopped. Reservations carry an idempotencyKey and
//   their own renterKey. A signed payment is stored before it is presented and is re-presented as is,
//   never signed again. A token lost with a response is recovered with the token rotation route. A
//   finished plan never runs again; it restarts only when every provider has forgotten the demo
//   rentals (idle deletion after IDLE_TTL_MS without reads).
// - Payments: the stock x402 client with this DO's own never-funded MOCK key
//   (WorkersMockComponentPayer, the composite's payer), verified and settled only by the
//   MockFacilitatorDO. No payer-side payment core, coordinator, journal or GuardedSigner: the
//   "customer" payment rows of the dashboard come from this DO's own step records.
// - Network: only the ROUTER self binding behind a tenant-confined fetch (demo tenant only) and the
//   FACILITATOR RPC (mock params). The fetch guard refuses every URL fetch.
// - At rest: the whole state (renterKeys, tokens, signed payments, MOCK key) is one AES-256-GCM sealed
//   row, keyed by HKDF(COMPOSITE_SEAL_SECRET, "payg/cf6w/demo-renter/v1", tenant). If it cannot be
//   opened (secret rotated), it is dropped and the plan runs again.
//
// The plan (resources are exclusive and the campaign needs every primitive, so the steps run in order):
//   1. ads-provider/ad-slot-01: reserve, then cancel the unpaid hold;
//   2. venue-provider/room-01: reserve, pay, activate, use (unlock, status_check), release;
//   3. media-campaign/campaign-01, the rental of rentals: reserve, pay, activate (CompositeDO A rents
//      event-production B and ads; B rents venue, av and livestream, each paid in MOCK), use every
//      operation through A and B, and leave it ACTIVE until its rental period ends.

import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { hkdfSync, randomBytes } from "node:crypto";
import { type CompositionNode, primitiveNode, READ_MODEL_VERSION, summarize } from "@payg/rental-domain";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import topo from "../../../../config/demo/d2-topology.json" with { type: "json" };
import { SecretBox } from "../../../composite-provider/src/secrets.ts";
import { newMockPayerKey } from "../../../composite-provider/src/settlement.ts";
import { WorkersMockComponentPayer } from "../component-payer.ts";
import { DoSqlPort } from "../do-sql-port.ts";
import { canonicalUrl, type FetchFn, tenantConfinedFetch, tenantOf } from "../identity.ts";
import { requireMaster } from "../secrets.ts";
import { COMPOSITES } from "../topology.ts";
import { answerPublic, buildPublicSnapshot, type PublicSnapshot, validPublicRoute } from "./public-view.ts";
import { assertStagingEnv, StagingConfigError, type StagingEnv } from "./staging-env.ts";

const MODE = "MOCK";
const AGENT_REF = "payg-staging-demo";
const SEAL_SALT = "payg/cf6w/demo-renter/v1";
/** The DO name of the one demo renter. */
export const DEMO_RENTER_NAME = "demo";
/** The fixed, non-secret demo tenant (never an Access principal's tenant, never the /healthz tenant). */
export const demoTenant = () => tenantOf("https://payg.egpivo.dev/demo", "payg-staging-demo");

const STATE_DDL = "CREATE TABLE IF NOT EXISTS demo_renter (id INTEGER PRIMARY KEY CHECK (id = 1), sealed TEXT NOT NULL)";
/** The public snapshot (public-view.ts): sanitized, not secret, so stored as plain JSON. */
const PUBLIC_DDL =
  "CREATE TABLE IF NOT EXISTS demo_public (id INTEGER PRIMARY KEY CHECK (id = 1), published_at INTEGER NOT NULL, snapshot TEXT NOT NULL)";
/** Owner reads republish the public snapshot at most this often. */
const PUBLISH_MIN_MS = 60_000;
const RENTAL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const CATEGORIES = ["active", "pending", "ended", "refund", "refused", "unknown"] as const;
type Category = (typeof CATEGORIES)[number];
const TERMINAL = new Set(["ENDED", "EXPIRED"]);
/** Retries of a failed plan run before the plan is marked failed (backoff 15 s x attempt). */
const MAX_RUNS = 5;
/** Fresh reservations per plan step when a hold is lost before it was paid. */
const MAX_TRIES = 3;
const STEP_TIMEOUT_MS = 180_000;

/** One rental of the plan. */
interface Plan {
  key: "cancelled" | "released" | "campaign";
  providerId: string;
  composite: boolean;
  resourceId: string;
  durationSec: number;
  pay: boolean;
  operations: string[];
  end: "cancel" | "release" | "keep";
}

const customer = topo.customer;
export const DEMO_PLAN: readonly Plan[] = [
  {
    key: "cancelled",
    providerId: "ads-provider",
    composite: false,
    resourceId: "ad-slot-01",
    durationSec: 300,
    pay: false,
    operations: [],
    end: "cancel",
  },
  {
    key: "released",
    providerId: "venue-provider",
    composite: false,
    resourceId: "room-01",
    durationSec: 300,
    pay: true,
    operations: ["unlock", "status_check"],
    end: "release",
  },
  {
    key: "campaign",
    providerId: customer.composite,
    composite: true,
    resourceId: customer.resourceId,
    durationSec: customer.durationSec,
    pay: true,
    operations: [...customer.operations],
    end: "keep",
  },
];

interface PaymentStep {
  paymentId: string;
  header: string;
  txId: string;
  amount: string;
  asaId: string | null;
  network: string;
  state: "signed" | "submitted" | "confirmed" | "rejected";
  reason: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  history: { state: string; at: string }[];
}

interface SeedRental {
  key: Plan["key"];
  try: number;
  requestId: string;
  renterKey: string;
  providerId: string;
  resourceId: string;
  durationSec: number;
  createdAt: string;
  rentalId: string | null;
  reservation: "pending" | "reserved" | "rejected";
  quote: { payTo: string; amount: string } | null;
  payment: PaymentStep | null;
  token: string | null;
  activation: "none" | "quoted" | "active" | "released";
  operations: string[];
  ended: boolean;
  /** Set when this try cannot go on (the next try, if any, is a new reservation). */
  error: string | null;
}

interface SeedState {
  version: 1;
  status: "seeding" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
  runs: number;
  key: string;
  payer: string;
  rentals: SeedRental[];
}

/** One dashboard GET, validated by the front and again here. */
export type DemoRoute =
  | { kind: "rentals"; category?: string; cursor?: string; limit?: number }
  | { kind: "composition"; rentalId: string }
  | { kind: "payments"; rentalId: string }
  | { kind: "policy" };

class StepError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(code);
  }
}

const nowIso = () => new Date().toISOString();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const newRenterKey = () => randomBytes(32).toString("base64url");

export function validDemoRoute(r: unknown): DemoRoute | null {
  const x = r as Record<string, unknown> | null;
  if (!x || typeof x !== "object") return null;
  if (x.kind === "policy") return { kind: "policy" };
  if ((x.kind === "composition" || x.kind === "payments") && typeof x.rentalId === "string" && RENTAL_ID_RE.test(x.rentalId))
    return { kind: x.kind, rentalId: x.rentalId };
  if (x.kind === "rentals") {
    const category = x.category === undefined ? undefined : String(x.category);
    const cursor = x.cursor === undefined ? undefined : String(x.cursor);
    const limit = x.limit === undefined ? undefined : Number(x.limit);
    if (category !== undefined && !(CATEGORIES as readonly string[]).includes(category)) return null;
    if (cursor !== undefined && !RENTAL_ID_RE.test(cursor)) return null;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) return null;
    return { kind: "rentals", category, cursor, limit };
  }
  return null;
}

/** Same rule as the MCP's RentalReader: the category from what the provider reports now. */
function categorize(rec: SeedRental, v: any): Category {
  if (rec.reservation === "rejected") return "refused";
  if (rec.reservation === "pending") return "pending";
  if (!v) return "unknown";
  const refund = v.composite?.refund?.status;
  if (v.error === "REFUND_OWED" || v.error === "REFUNDED" || (refund && refund !== "none")) return "refund";
  if (v.error === "COMPONENT_UNAVAILABLE") return "ended";
  if (v.state === "ACTIVE") return "active";
  if (v.state && TERMINAL.has(v.state)) return "ended";
  if (v.state === "HELD" || v.state === "SETTLING" || v.state === "UNKNOWN") return "pending";
  return "unknown";
}

export class DemoRenterDO extends DurableObject<StagingEnv> {
  private readonly db: DoSqlPort;
  private readonly refusal: string | null = null;
  private readonly box: SecretBox | null = null;
  private readonly tenant: string;
  private readonly aad: string;
  private readonly publicDemo: boolean = false;

  constructor(ctx: DurableObjectState, env: StagingEnv) {
    super(ctx, env);
    this.db = new DoSqlPort(ctx.storage);
    this.tenant = demoTenant();
    this.aad = `${this.tenant}/${DEMO_RENTER_NAME}`;
    try {
      // Fail closed before anything is stored: MOCK staging and PAYG_DEMO_DATA=1 only.
      const cfg = assertStagingEnv(env);
      if (!cfg.demoData) throw new StagingConfigError("STAGING_CONFIG_INVALID", "PAYG_DEMO_DATA is off");
      this.publicDemo = cfg.publicDemo;
      const master = requireMaster(env.COMPOSITE_SEAL_SECRET, "COMPOSITE_SEAL_SECRET");
      this.box = new SecretBox(Buffer.from(hkdfSync("sha256", master, SEAL_SALT, this.aad, 32)));
    } catch (e) {
      this.refusal = (e as { code?: string }).code ?? "CONFIG_INVALID";
      return;
    }
    this.db.exec(STATE_DDL);
    this.db.exec(PUBLIC_DDL);
  }

  // ------------------------------------------------------------------ state
  private load(): SeedState | null {
    const row = this.db.prepare("SELECT sealed FROM demo_renter WHERE id = 1").get();
    if (!row) return null;
    try {
      const s = JSON.parse(this.box!.open(String(row.sealed), this.aad)) as SeedState;
      if (s.version !== 1) throw new Error("version");
      return s;
    } catch {
      // Unreadable (secret rotated or tampered): drop it; the plan runs again on the next read.
      this.db.prepare("DELETE FROM demo_renter WHERE id = 1").run();
      return null;
    }
  }

  private save(s: SeedState) {
    this.db
      .prepare("INSERT INTO demo_renter (id, sealed) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET sealed = excluded.sealed")
      .run(this.box!.seal(JSON.stringify(s), this.aad));
  }

  /** Lazy trigger: an empty DO stores a fresh plan state and arms its own alarm. */
  private async start(): Promise<SeedState> {
    const key = newMockPayerKey();
    const s: SeedState = {
      version: 1,
      status: "seeding",
      startedAt: nowIso(),
      finishedAt: null,
      runs: 0,
      key,
      payer: new WorkersMockComponentPayer(key, async () => ({ lastRound: 1 })).payer,
      rentals: [],
    };
    this.save(s);
    await this.ctx.storage.setAlarm(Date.now());
    console.log(JSON.stringify({ level: "info", event: "demo.seed_started" }));
    return s;
  }

  private fetcher(): FetchFn {
    return tenantConfinedFetch(this.tenant, (input, init) => this.env.ROUTER.fetch(input as any, init));
  }

  private url(r: { providerId: string }, path: string) {
    return `${canonicalUrl(this.tenant, "p", r.providerId)}${path}`;
  }

  // ------------------------------------------------------------------ the plan (alarm only)
  async alarm(): Promise<void> {
    if (this.refusal) return;
    const s = this.load();
    if (s?.status !== "seeding") return;
    s.runs++;
    this.save(s);
    try {
      await this.run(s);
      s.status = "done";
      s.finishedAt = nowIso();
      this.save(s);
      console.log(JSON.stringify({ level: "info", event: "demo.seed_done", rentals: s.rentals.length }));
      await this.publish(s);
    } catch (e) {
      const code = e instanceof StepError ? e.code : "ERROR";
      console.log(JSON.stringify({ level: "warn", event: "demo.seed_retry", run: s.runs, code }));
      if (s.runs >= MAX_RUNS) {
        s.status = "failed";
        s.finishedAt = nowIso();
        this.save(s);
        await this.publish(s);
        return;
      }
      await this.ctx.storage.setAlarm(Date.now() + 15_000 * s.runs);
    }
  }

  private async run(s: SeedState) {
    const fetch = this.fetcher();
    const payer = new WorkersMockComponentPayer(s.key, () => this.env.FACILITATOR.params(this.tenant));
    for (const plan of DEMO_PLAN) {
      for (;;) {
        const tries = s.rentals.filter((r) => r.key === plan.key);
        let r = tries.at(-1);
        if (r && (r.ended || (plan.end === "keep" && r.operations.length === plan.operations.length && !r.error))) break;
        if (r?.error) {
          if (tries.length >= MAX_TRIES) break; // give up on this step; the rentals made so far stay visible
          r = undefined;
        }
        if (!r) {
          r = {
            key: plan.key,
            try: tries.length + 1,
            requestId: `demo-${plan.key}-${s.startedAt.replace(/[^0-9]/g, "").slice(0, 14)}-${tries.length + 1}`,
            renterKey: newRenterKey(),
            providerId: plan.providerId,
            resourceId: plan.resourceId,
            durationSec: plan.durationSec,
            createdAt: nowIso(),
            rentalId: null,
            reservation: "pending",
            quote: null,
            payment: null,
            token: null,
            activation: "none",
            operations: [],
            ended: false,
            error: null,
          };
          s.rentals.push(r);
          this.save(s);
        }
        try {
          await this.step(s, r, plan, fetch, payer);
        } catch (e) {
          if (e instanceof StepError && !e.retryable) {
            r.error = e.code;
            this.save(s);
            continue;
          }
          throw e;
        }
        if (plan.end === "keep") break;
      }
    }
  }

  /** Drive one rental to the end of its plan. Every transition is saved before the next call. */
  private async step(s: SeedState, r: SeedRental, plan: Plan, fetch: FetchFn, payer: WorkersMockComponentPayer) {
    const auth = { "X-Renter-Key": r.renterKey };
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(this.url(r, path), {
        method,
        headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, json, res };
    };

    // reserve (idempotent: same idempotencyKey and renterKey -> the same rental)
    if (!r.rentalId) {
      const deadline = Date.now() + STEP_TIMEOUT_MS;
      for (;;) {
        const x = await call(
          "POST",
          "/rentals",
          { resourceId: r.resourceId, durationSec: r.durationSec, payer: payer.payer, idempotencyKey: r.requestId },
          { ...auth, "X-Agent-Ref": AGENT_REF },
        );
        if ((x.status === 200 || x.status === 201) && typeof x.json?.rentalId === "string") {
          r.rentalId = x.json.rentalId;
          r.reservation = "reserved";
          if (typeof x.json.payTo === "string" && typeof x.json.amount === "string")
            r.quote = { payTo: x.json.payTo, amount: x.json.amount };
          this.save(s);
          break;
        }
        if (x.status === 409 && x.json?.error === "OCCUPIED" && Date.now() < deadline) {
          // An earlier demo hold or rental still occupies the resource: wait for it to end.
          await sleep(5_000);
          continue;
        }
        if (x.status >= 500) throw new StepError(`RESERVE_${x.status}`, true);
        r.reservation = "rejected";
        this.save(s);
        throw new StepError(`RESERVE_${x.json?.error ?? x.status}`, false);
      }
    }
    const id = encodeURIComponent(r.rentalId!);

    if (plan.end === "cancel" && !r.ended) {
      const x = await call("POST", `/rentals/${id}/cancel`, undefined, auth);
      if (x.status !== 200) throw new StepError(`CANCEL_${x.json?.error ?? x.status}`, x.status >= 500);
      r.ended = true;
      this.save(s);
      return;
    }

    // pay and activate: sign once, store, then present (and re-present) the same payment
    if (plan.pay && r.activation !== "active" && r.activation !== "released") {
      if (!r.payment) {
        const q = await call("POST", `/rentals/${id}/activate`, undefined, auth);
        if (q.status !== 402) throw new StepError(`ACTIVATE_${q.json?.error ?? q.status}`, q.status >= 500);
        const prHeader = q.res.headers.get("PAYMENT-REQUIRED");
        if (!prHeader) throw new StepError("NO_PAYMENT_REQUIRED", false);
        const pr = decodePaymentRequiredHeader(prHeader);
        const req = r.quote ? pr.accepts.find((a) => a.payTo === r.quote!.payTo && a.amount === r.quote!.amount) : pr.accepts[0];
        if (!req) throw new StepError("QUOTE_MISMATCH", false);
        r.activation = "quoted";
        const signed = await payer.pay(prHeader, { payTo: req.payTo, amount: req.amount });
        const at = nowIso();
        r.payment = {
          paymentId: `pay-${r.requestId}`,
          header: signed.header,
          txId: signed.txId,
          amount: req.amount,
          asaId: typeof req.asset === "string" ? req.asset : null,
          network: req.network,
          state: "signed",
          reason: null,
          attempts: 0,
          createdAt: at,
          updatedAt: at,
          history: [{ state: "signed", at }],
        };
        this.save(s);
      }
      const p = r.payment;
      const mark = (state: PaymentStep["state"], reason: string | null = null) => {
        if (p.state === state) return;
        p.state = state;
        p.reason = reason;
        p.updatedAt = nowIso();
        p.history.push({ state, at: p.updatedAt });
      };
      const deadline = Date.now() + STEP_TIMEOUT_MS;
      for (;;) {
        p.attempts++;
        const x = await call("POST", `/rentals/${id}/activate`, undefined, { ...auth, "PAYMENT-SIGNATURE": p.header });
        if (x.status === 200) {
          mark("confirmed");
          r.activation = "active";
          if (typeof x.json?.accessToken === "string") r.token = x.json.accessToken;
          this.save(s);
          break;
        }
        if (x.status === 202 && Date.now() < deadline) {
          mark("submitted");
          this.save(s);
          await sleep(2_000);
          continue;
        }
        if (x.status >= 500 || x.status === 202) throw new StepError(`ACTIVATE_${x.status}`, true);
        mark("rejected", String(x.json?.error ?? x.status));
        this.save(s);
        throw new StepError(`ACTIVATE_${x.json?.error ?? x.status}`, false);
      }
    }

    // use: every operation once, through the device (primitive) or the composite's access gateway
    if (r.activation === "active" && r.operations.length < plan.operations.length) {
      if (!r.token) {
        // The activation response was lost after the token was issued: rotate (never pays, never signs).
        const x = await call("POST", `/rentals/${id}/access-token/rotate`, undefined, auth);
        if (x.status !== 200 || typeof x.json?.accessToken !== "string") throw new StepError(`ROTATE_${x.json?.error ?? x.status}`, true);
        r.token = x.json.accessToken;
        this.save(s);
      }
      for (const op of plan.operations.slice(r.operations.length)) {
        const base = plan.composite ? canonicalUrl(this.tenant, "p", r.providerId) : canonicalUrl(this.tenant, "d", r.providerId);
        const res = await fetch(`${base}/device/${encodeURIComponent(r.resourceId)}/operations`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ operation: op }),
        });
        await res.arrayBuffer();
        if (res.status !== 200) throw new StepError(`OPERATE_${res.status}`, res.status >= 500);
        r.operations.push(op);
        this.save(s);
      }
    }

    // release (idempotent)
    if (plan.end === "release" && r.activation === "active") {
      const x = await call("POST", `/rentals/${id}/release`, undefined, auth);
      if (x.status !== 200) throw new StepError(`RELEASE_${x.json?.error ?? x.status}`, x.status >= 500);
      r.activation = "released";
      r.ended = true;
      r.token = null;
      this.save(s);
    }
  }

  // ------------------------------------------------------------------ the dashboard's reads
  private async view(r: SeedRental): Promise<{ v: any; reason: string | null; notFound: boolean }> {
    if (!r.rentalId) return { v: null, reason: null, notFound: false };
    try {
      const res = await this.fetcher()(this.url(r, `/rentals/${encodeURIComponent(r.rentalId)}`), {
        headers: { accept: "application/json", "X-Renter-Key": r.renterKey },
      });
      const body = (await res.json().catch(() => null)) as any;
      if (res.status === 200 && body && typeof body === "object") {
        // MOCK only: a provider that reports anything else, or chain evidence, is not relayed.
        const pays = Array.isArray(body.payments) ? body.payments : [];
        if (
          (body.mode !== undefined && body.mode !== MODE) ||
          pays.some((p: any) => p.explorerUrl != null || p.evidenceSource === "chain" || p.confirmedRound != null)
        )
          return { v: null, reason: "EVIDENCE_MODE_MISMATCH", notFound: false };
        return { v: body, reason: null, notFound: false };
      }
      return { v: null, reason: String(body?.error ?? `HTTP_${res.status}`), notFound: res.status === 404 };
    } catch {
      return { v: null, reason: "UPSTREAM_ERROR", notFound: false };
    }
  }

  private async item(r: SeedRental) {
    const { v, reason, notFound } = await this.view(r);
    return {
      notFound,
      item: {
        rentalId: r.rentalId,
        requestId: r.requestId,
        resourceId: r.resourceId,
        durationSec: r.durationSec,
        category: categorize(r, v),
        state: v?.state ?? null,
        compositeState: v?.composite?.state ?? null,
        refund: v?.composite?.refund?.status ?? null,
        reservation: r.reservation,
        activation: r.activation,
        freshness: v ? ("LIVE" as const) : ("UNKNOWN" as const),
        reason,
        createdAt: r.createdAt,
      },
    };
  }

  private demoInfo(s: SeedState) {
    return {
      status: s.status,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      note: "MOCK demo renter of the staging deployment: rentals made by the Worker itself with a never-funded MOCK key; nothing touches a blockchain.",
    };
  }

  private async rentals(s: SeedState, q: { category?: string; cursor?: string; limit?: number }) {
    const limit = Math.min(Math.max(q.limit ?? 20, 1), 50);
    const all = [...s.rentals].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    const start = q.cursor ? all.findIndex((r) => r.requestId === q.cursor) + 1 : 0;
    if (q.cursor && start === 0) return { error: { code: "BAD_CURSOR", message: "unknown cursor" } };
    const items: Awaited<ReturnType<DemoRenterDO["item"]>>["item"][] = [];
    let reserved = 0;
    let forgotten = 0;
    let i = start;
    for (; i < all.length && items.length < limit; i++) {
      const it = await this.item(all[i]);
      if (all[i].rentalId) reserved++;
      if (it.notFound) forgotten++;
      if (!q.category || it.item.category === q.category) items.push(it.item);
    }
    const counts: Record<string, number> = {};
    for (const x of items) counts[x.category] = (counts[x.category] ?? 0) + 1;
    return {
      data: {
        schemaVersion: READ_MODEL_VERSION,
        items,
        nextCursor: i < all.length ? all[i - 1].requestId : null,
        counts,
        demo: this.demoInfo(s),
      },
      // Every provider forgot every demo rental (idle deletion): the plan runs again.
      stale: s.status !== "seeding" && !q.cursor && !q.category && reserved > 0 && forgotten === reserved && i >= all.length,
    };
  }

  private async composition(r: SeedRental) {
    const { v, reason } = await this.view(r);
    if (!v) return { error: { code: reason ?? "UPSTREAM_ERROR", message: "the provider did not answer", retryable: true } };
    if (v.composite) {
      const res = await this.fetcher()(this.url(r, `/rentals/${encodeURIComponent(r.rentalId!)}/composition`), {
        headers: { accept: "application/json", "X-Renter-Key": r.renterKey },
      });
      const c = (await res.json().catch(() => null)) as any;
      if (res.status !== 200 || !c || c.rentalId !== r.rentalId)
        return { error: { code: "INVALID_UPSTREAM_RESPONSE", message: "composition unavailable", retryable: true } };
      if (c.mode !== MODE)
        return { error: { code: "EVIDENCE_MODE_MISMATCH", message: "the provider reported a non-MOCK composition", retryable: false } };
      const root = c.root as CompositionNode;
      return {
        data: { schemaVersion: READ_MODEL_VERSION, rentalId: r.rentalId, root, refund: c.refund ?? null, summary: summarize(root) },
      };
    }
    const root = primitiveNode(
      {
        resourceId: v.resourceId,
        state: v.state ?? "UNKNOWN",
        holdUntil: v.holdUntil ?? null,
        activatedAt: v.activatedAt ?? null,
        exclusiveUntil: v.exclusiveUntil ?? null,
        endedAt: v.endedAt ?? null,
        payments: Array.isArray(v.payments) ? v.payments : [],
      },
      { path: "", role: null, providerId: null, observedAt: Math.floor(Date.now() / 1000) },
    );
    return { data: { schemaVersion: READ_MODEL_VERSION, rentalId: r.rentalId, root, refund: null, summary: summarize(root) } };
  }

  private async payments(r: SeedRental) {
    const { v, reason } = await this.view(r);
    const p = r.payment;
    const customerRows = p
      ? [
          {
            paymentId: p.paymentId,
            purpose: "activation",
            state: p.state,
            // Phase 0 vocabulary: only "mock" is a confirmed MOCK settlement.
            settlement: p.state === "confirmed" ? "mock" : p.state === "rejected" ? "none" : "mock_pending",
            amount: p.amount,
            asaId: p.asaId,
            network: p.network,
            txId: p.txId,
            reason: p.reason,
            submissionAttempts: p.attempts,
            createdAt: p.createdAt,
            updatedAt: p.updatedAt,
            history: p.history,
          },
        ]
      : [];
    const refundStatus = v?.composite?.refund?.status ?? null;
    return {
      data: {
        schemaVersion: READ_MODEL_VERSION,
        rentalId: r.rentalId,
        customer: customerRows,
        provider: v
          ? {
              freshness: "LIVE" as const,
              payments: (Array.isArray(v.payments) ? v.payments : []).map((q: any) => ({
                kind: q.kind,
                txId: q.txId,
                status: q.status,
                amount: q.amount,
                asaId: q.asaId,
                evidenceSource: q.evidenceSource,
                confirmation: q.mock?.confirmation ?? null,
                settledAt: q.settledAt,
                confirmedRound: q.confirmedRound,
                explorerUrl: q.explorerUrl,
              })),
            }
          : { freshness: "UNKNOWN" as const, payments: [], reason },
        refund: {
          status: refundStatus,
          compositeState: v?.composite?.state ?? null,
          stage:
            refundStatus === "refunded"
              ? "REFUNDED"
              : refundStatus === "submitted"
                ? "REFUND_PENDING"
                : refundStatus === "owed"
                  ? v?.composite?.state === "REFUND_PENDING"
                    ? "REFUND_PENDING"
                    : "REFUND_DUE"
                  : null,
        },
        note: "MOCK: txIds are mock settlement ids; nothing was sent to a blockchain. Only a 'mock' label means a confirmed mock settlement.",
      },
    };
  }

  private policy() {
    const a = COMPOSITES.get(customer.composite);
    return {
      data: {
        schemaVersion: READ_MODEL_VERSION,
        policy: "configured",
        // The dashboard is read only: nothing it shows can pay.
        paymentsAllowed: false,
        reasons: ["READ_ONLY_CAPABILITY"],
        capability: "readonly",
        limits: { ...customer.policy },
        allows: { thisProvider: a !== undefined, providers: 1, recipients: 1, assets: 1, networks: 1, assetOptIn: false },
        note: "MOCK demo renter: a fixed MOCK policy. Read-only summary; no tool or route can change it.",
      },
    };
  }

  // ------------------------------------------------------------------ the public snapshot
  /** Public alias of a demo rental (public-view.ts PUBLIC_ALIAS_RE). */
  private alias(r: SeedRental): string | null {
    return r.rentalId ? `demo-${r.key}-${r.try}` : null;
  }

  private publishedAt(): number | null {
    const row = this.db.prepare("SELECT published_at FROM demo_public WHERE id = 1").get();
    return row ? Number(row.published_at) : null;
  }

  /**
   * Owner side only (the seeder's alarm, an Access-authenticated dashboard read): read every demo
   * rental through the providers, sanitize (public-view.ts) and store the public snapshot. Never
   * throws: a failed publish keeps the previous snapshot.
   */
  private async publish(s: SeedState): Promise<void> {
    if (!this.publicDemo) return;
    try {
      const all = [...s.rentals].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
      const rentals = [];
      for (const r of all) {
        const { item } = await this.item(r);
        rentals.push({
          alias: this.alias(r),
          item,
          composition: r.rentalId ? await this.composition(r) : null,
          payments: r.rentalId ? await this.payments(r) : null,
        });
      }
      const now = Date.now();
      const snap = buildPublicSnapshot({
        publishedAt: new Date(now).toISOString(),
        demo: { status: s.status, startedAt: s.startedAt, finishedAt: s.finishedAt },
        rentals,
      });
      this.db
        .prepare(
          "INSERT INTO demo_public (id, published_at, snapshot) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET published_at = excluded.published_at, snapshot = excluded.snapshot",
        )
        .run(now, JSON.stringify(snap));
      console.log(JSON.stringify({ level: "info", event: "demo.public_published", rentals: snap.items.length }));
    } catch {
      console.log(JSON.stringify({ level: "warn", event: "demo.public_publish_failed" }));
    }
  }

  /**
   * The public RPC method (PAYG_PUBLIC_DEMO=1, /demo/api/* of the front): one SELECT of the stored
   * snapshot. Never seeds, never arms an alarm, never calls a provider or the facilitator, never writes.
   */
  async publicRead(route: unknown): Promise<{ status: number; body: string }> {
    const out = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
    if (this.refusal || !this.publicDemo)
      return out(404, { ok: false, mode: MODE, code: "NOT_FOUND", message: "no such route", retryable: false });
    const q = validPublicRoute(route);
    if (!q) return out(400, { ok: false, mode: MODE, code: "BAD_REQUEST", message: "invalid query", retryable: false });
    let snap: PublicSnapshot | null = null;
    if (q.kind !== "policy") {
      const row = this.db.prepare("SELECT snapshot FROM demo_public WHERE id = 1").get();
      try {
        snap = row ? (JSON.parse(String(row.snapshot)) as PublicSnapshot) : null;
      } catch {
        snap = null;
      }
    }
    const a = answerPublic(q, snap, this.policy().data);
    return out(a.status, a.body);
  }

  /**
   * The one RPC method: one GET of the dashboard API, in the MCP dashboard's envelope
   * (`{ok, mode, data}` / `{ok:false, mode, code, message, retryable}`). Never returns a renterKey,
   * token, signed payment or key. On an empty DO it starts the plan (lazy trigger) and answers with
   * what exists so far.
   */
  async read(route: DemoRoute): Promise<{ status: number; body: string }> {
    const out = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
    const fail = (status: number, code: string, message: string, retryable = false) =>
      out(status, { ok: false, mode: MODE, code, message, retryable });
    if (this.refusal) return fail(503, this.refusal, "the demo renter refused its configuration (MOCK staging with PAYG_DEMO_DATA=1 only)");
    const q = validDemoRoute(route);
    if (!q) return fail(400, "BAD_REQUEST", "invalid query");
    const s = this.load() ?? (await this.start());
    const done = (x: { data?: unknown; error?: { code: string; message: string; retryable?: boolean } }) =>
      x.error ? fail(200, x.error.code, x.error.message, x.error.retryable ?? false) : out(200, { ok: true, mode: MODE, data: x.data });
    switch (q.kind) {
      case "policy":
        return done(this.policy());
      case "rentals": {
        const x = await this.rentals(s, q);
        if (x.stale) {
          console.log(JSON.stringify({ level: "info", event: "demo.seed_restart" }));
          this.db.prepare("DELETE FROM demo_renter WHERE id = 1").run();
          await this.start();
        } else if (this.publicDemo && s.status !== "seeding" && !q.cursor && !q.category) {
          // Owner (Access) read: refresh the public snapshot, at most once per PUBLISH_MIN_MS.
          const last = this.publishedAt();
          if (last === null || Date.now() - last >= PUBLISH_MIN_MS) await this.publish(s);
        }
        return done(x);
      }
      default: {
        const r = s.rentals.find((x) => x.rentalId === q.rentalId);
        if (!r)
          return fail(
            200,
            "NO_CREDENTIAL",
            "the demo renter holds no credential for that rentalId (only rentals it reserved are readable)",
          );
        return done(q.kind === "composition" ? await this.composition(r) : await this.payments(r));
      }
    }
  }
}
