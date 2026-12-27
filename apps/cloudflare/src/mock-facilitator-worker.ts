// payg-mock-facilitator (Task 015 CF-2, design §2.1, §4.2): the MOCK facilitator, algod and indexer
// reads as RPC on a `WorkerEntrypoint` with no HTTP route, and the ledger in a `MockFacilitatorDO`
// per tenant (DO name `<tenant>`) with a `settlements` table (tx_id UNIQUE keeps settle idempotent).
//
// Verification is the shared, real check of the Node mock (`mock-facilitator-core.ts`): canonical
// single-signature axfer on the pinned genesis, valid Ed25519 signature, exact asset/amount/payTo.
// Rounds are assigned as the Node mock does: settle N gets confirmed round MOCK_FIRST_ROUND + N.
// `lookup` answers what the provider's AlgorandChainClient derives from the Node mock's algod/indexer
// responses: the settlement if known, otherwise not_found at the current round (the mock algod
// never reports a pending transaction). It settles nothing anywhere; nothing leaves the Worker.
//
// CF-3 additions:
// - `params` answers what the Node mock algod's /v2/transactions/params answers (the last round), so
//   a composite's MOCK component payer can build its payment without any URL (component-payer.ts).
// - Idle deletion (design §1.6, D-13(a)): the ledger DO records its last activity and deletes its
//   own storage when idle for IDLE_TTL_MS. It never has pending work (no reconciler).
// - Test build only: `dumpTables()` and a settle hold (`holdNextSettle`/`releaseSettle`, the Workers
//   form of the Node mock's /_mock/hold-next-settle used by the D2 drills).
import { DurableObject, type DurableObjectNamespace, type DurableObjectState, type Stub, WorkerEntrypoint } from "cloudflare:workers";
import { MOCK_NETWORK } from "../../rental-mcp/src/runtime/mock-constants.ts";
import { checkPayment, MOCK_FIRST_ROUND, type MockSettlement, mockSupported } from "../../rental-mcp/src/runtime/mock-facilitator-core.ts";
import type { TxLookup } from "../../rental-server/src/chain.ts";
import { AlarmScheduler, alarmConfig } from "./alarms.ts";
import { dumpTables } from "./debug.ts";
import { DoSqlPort } from "./do-sql-port.ts";
import { egressProbe } from "./egress-probe.ts";
import { assertMockOnlyEnv, installFetchGuard } from "./fetch-guard.ts";
import { isTenant } from "./identity.ts";
import { notFound } from "./paths.ts";
import type { FacilitatorRpc } from "./rpc.ts";

installFetchGuard();

export interface FacilitatorEnv {
  FACILITATOR_DO: DurableObjectNamespace<MockFacilitatorDO>;
  [k: string]: unknown;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settlements (
  seq               INTEGER PRIMARY KEY,
  tx_id             TEXT NOT NULL UNIQUE,
  payer             TEXT NOT NULL,
  receiver          TEXT NOT NULL,
  asset_id          TEXT NOT NULL,
  amount            TEXT NOT NULL,
  confirmed_round   INTEGER NOT NULL,
  round_time        INTEGER NOT NULL,
  signed_txn_sha256 TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  kind    TEXT NOT NULL CHECK (kind IN ('verify','settle')),
  tx_id   TEXT,
  ok      INTEGER NOT NULL,
  replay  INTEGER NOT NULL DEFAULT 0,
  reason  TEXT
);
`;

type Body = { paymentPayload: unknown; paymentRequirements: unknown };
const nowSec = () => Math.floor(Date.now() / 1000);

const toSettlement = (r: Record<string, any>): MockSettlement => ({
  seq: Number(r.seq),
  txId: r.tx_id,
  payer: r.payer,
  receiver: r.receiver,
  assetId: r.asset_id,
  amount: r.amount,
  confirmedRound: Number(r.confirmed_round),
  roundTime: Number(r.round_time),
  signedTxnSha256: r.signed_txn_sha256,
});

export class MockFacilitatorDO extends DurableObject<FacilitatorEnv> {
  private readonly db: DoSqlPort;
  private readonly alarms: AlarmScheduler;
  private schemaReady = false;
  /** Test build only: settles to hold, and the waiters of held settles. */
  protected hold = { count: 0, held: [] as string[], waiters: [] as (() => void)[] };

  constructor(ctx: DurableObjectState, env: FacilitatorEnv) {
    super(ctx, env);
    this.db = new DoSqlPort(ctx.storage);
    this.alarms = new AlarmScheduler(ctx.storage, this.db, alarmConfig(env));
    void ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  private ensureSchema() {
    if (this.schemaReady) return;
    this.db.exec(SCHEMA);
    this.alarms.init();
    this.schemaReady = true;
  }

  /** Every RPC records activity and keeps the idle alarm armed (no pending work, ever). */
  private async active() {
    this.ensureSchema();
    this.alarms.touch();
    await this.alarms.armAfterRequest(false);
  }

  async alarm() {
    this.ensureSchema();
    if (this.alarms.idleDue()) {
      await this.alarms.deleteSelf();
      this.schemaReady = false;
      return;
    }
    await this.alarms.rearm(false);
  }

  private size(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM settlements").get()!.n);
  }

  private round(): number {
    return MOCK_FIRST_ROUND + this.size();
  }

  private call(kind: "verify" | "settle", txId: string | null, ok: boolean, reason?: string, replay = false) {
    this.db
      .prepare("INSERT INTO calls (kind, tx_id, ok, replay, reason) VALUES (?, ?, ?, ?, ?)")
      .run(kind, txId, ok ? 1 : 0, replay ? 1 : 0, reason ?? null);
  }

  async supported() {
    await this.active();
    return mockSupported();
  }

  /** The mock algod's suggested-params answer: the current mock round (no URL involved). */
  async params() {
    await this.active();
    return { lastRound: this.round() };
  }

  async verify(body: Body) {
    await this.active();
    const c = checkPayment(body);
    this.call("verify", c.ok ? c.s.txId : null, c.ok, c.ok ? undefined : c.reason);
    return c.ok ? { isValid: true, payer: c.s.payer } : { isValid: false, invalidReason: c.reason };
  }

  async settle(body: Body) {
    await this.active();
    const c = checkPayment(body);
    if (!c.ok) {
      this.call("settle", null, false, c.reason);
      return { success: false, errorReason: c.reason, transaction: "", network: MOCK_NETWORK };
    }
    if (__PAYG_TEST_BUILD__ && this.hold.count > 0) {
      // Test build only (D2 drills): park this settle until the test releases it.
      this.hold.count--;
      this.hold.held.push(c.s.txId);
      await new Promise<void>((r) => this.hold.waiters.push(r));
    }
    // Check and insert in one synchronous transaction: idempotent per txId.
    const settled = this.db.transaction(() => {
      const prior = this.db.prepare("SELECT * FROM settlements WHERE tx_id = ?").get(c.s.txId);
      if (prior) {
        this.call("settle", c.s.txId, true, undefined, true);
        return toSettlement(prior);
      }
      const size = this.size();
      const s: MockSettlement = { ...c.s, seq: size + 1, confirmedRound: MOCK_FIRST_ROUND + size + 1, roundTime: nowSec() };
      this.db
        .prepare(
          `INSERT INTO settlements (seq, tx_id, payer, receiver, asset_id, amount, confirmed_round, round_time, signed_txn_sha256)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(s.seq, s.txId, s.payer, s.receiver, s.assetId, s.amount, s.confirmedRound, s.roundTime, s.signedTxnSha256);
      this.call("settle", s.txId, true);
      return s;
    });
    return { success: true, transaction: settled.txId, network: MOCK_NETWORK, payer: settled.payer };
  }

  async lookup(txId: string): Promise<TxLookup> {
    await this.active();
    const r = this.db.prepare("SELECT * FROM settlements WHERE tx_id = ?").get(String(txId));
    if (!r) {
      const round = this.round();
      return { status: "not_found", nodeRound: round, indexerRound: round };
    }
    const s = toSettlement(r);
    return {
      status: "found",
      tx: {
        txId: s.txId,
        confirmedRound: s.confirmedRound,
        roundTime: s.roundTime,
        sender: s.payer,
        receiver: s.receiver,
        assetId: s.assetId,
        amount: BigInt(s.amount),
      },
    };
  }

  /** Audit (mock only, like the Node mock's GET /_mock/evidence). No secrets are stored here. */
  async evidence() {
    await this.active();
    const calls = this.db.prepare("SELECT kind, tx_id, ok, replay, reason FROM calls ORDER BY id").all();
    return {
      mode: "mock" as const,
      network: MOCK_NETWORK,
      settlements: this.db.prepare("SELECT * FROM settlements ORDER BY seq").all().map(toSettlement),
      calls: calls.map((c) => ({ kind: c.kind, txId: c.tx_id, ok: c.ok === 1, replay: c.replay === 1, reason: c.reason })),
      held: [...this.hold.held],
    };
  }
}

if (__PAYG_TEST_BUILD__) {
  // Test build only (design §5.1): compiled out of every deployable bundle.
  Object.assign(MockFacilitatorDO.prototype, {
    dumpTables(this: MockFacilitatorDO) {
      return dumpTables((this as any).ctx.storage);
    },
    alarmState(this: MockFacilitatorDO) {
      return (this as any).alarms.state();
    },
    holdNextSettle(this: MockFacilitatorDO, count: number) {
      (this as any).hold.count = Math.max(0, Math.floor(Number(count) || 0));
      return { holding: (this as any).hold.count };
    },
    releaseSettle(this: MockFacilitatorDO) {
      const h = (this as any).hold;
      const n = h.waiters.length;
      for (const w of h.waiters.splice(0)) w();
      return { released: n };
    },
  });
}

/** RPC entrypoint (the FACILITATOR binding). No HTTP route: fetch answers 404. */
export default class MockFacilitator extends WorkerEntrypoint<FacilitatorEnv> implements FacilitatorRpc {
  private stub(tenant: string): Stub<MockFacilitatorDO> {
    assertMockOnlyEnv(this.env);
    if (!isTenant(tenant)) throw new Error("invalid tenant");
    return this.env.FACILITATOR_DO.get(this.env.FACILITATOR_DO.idFromName(tenant));
  }

  async fetch(req: Request): Promise<Response> {
    return (await egressProbe(req)) ?? notFound();
  }

  supported(tenant: string) {
    return this.stub(tenant).supported() as any;
  }
  verify(tenant: string, body: Body) {
    return this.stub(tenant).verify(body) as any;
  }
  settle(tenant: string, body: Body) {
    return this.stub(tenant).settle(body) as any;
  }
  lookup(tenant: string, txId: string) {
    return this.stub(tenant).lookup(txId);
  }
  params(tenant: string) {
    return this.stub(tenant).params();
  }
  evidence(tenant: string) {
    return this.stub(tenant).evidence();
  }
}

if (__PAYG_TEST_BUILD__) {
  // Test build only: the harness reaches the per-tenant ledger DO's debug methods through the entry.
  const call = (self: MockFacilitator, tenant: string, m: string, ...a: unknown[]) => ((self as any).stub(tenant) as any)[m](...a);
  Object.assign(MockFacilitator.prototype, {
    dumpTables(this: MockFacilitator, tenant: string) {
      return call(this, tenant, "dumpTables");
    },
    alarmState(this: MockFacilitator, tenant: string) {
      return call(this, tenant, "alarmState");
    },
    holdNextSettle(this: MockFacilitator, tenant: string, count: number) {
      return call(this, tenant, "holdNextSettle", count);
    },
    releaseSettle(this: MockFacilitator, tenant: string) {
      return call(this, tenant, "releaseSettle");
    },
  });
}
