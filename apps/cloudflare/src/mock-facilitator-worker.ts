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
import { DurableObject, type DurableObjectNamespace, type DurableObjectState, type Stub, WorkerEntrypoint } from "cloudflare:workers";
import { MOCK_NETWORK } from "../../rental-mcp/src/runtime/mock-constants.ts";
import { checkPayment, MOCK_FIRST_ROUND, type MockSettlement, mockSupported } from "../../rental-mcp/src/runtime/mock-facilitator-core.ts";
import type { TxLookup } from "../../rental-server/src/chain.ts";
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

  constructor(ctx: DurableObjectState, env: FacilitatorEnv) {
    super(ctx, env);
    this.db = new DoSqlPort(ctx.storage);
    void ctx.blockConcurrencyWhile(async () => this.db.exec(SCHEMA));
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

  supported() {
    return mockSupported();
  }

  verify(body: Body) {
    const c = checkPayment(body);
    this.call("verify", c.ok ? c.s.txId : null, c.ok, c.ok ? undefined : c.reason);
    return c.ok ? { isValid: true, payer: c.s.payer } : { isValid: false, invalidReason: c.reason };
  }

  settle(body: Body) {
    const c = checkPayment(body);
    if (!c.ok) {
      this.call("settle", null, false, c.reason);
      return { success: false, errorReason: c.reason, transaction: "", network: MOCK_NETWORK };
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

  lookup(txId: string): TxLookup {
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
  evidence() {
    const calls = this.db.prepare("SELECT kind, tx_id, ok, replay, reason FROM calls ORDER BY id").all();
    return {
      mode: "mock" as const,
      network: MOCK_NETWORK,
      settlements: this.db.prepare("SELECT * FROM settlements ORDER BY seq").all().map(toSettlement),
      calls: calls.map((c) => ({ kind: c.kind, txId: c.tx_id, ok: c.ok === 1, replay: c.replay === 1, reason: c.reason })),
    };
  }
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
  evidence(tenant: string) {
    return this.stub(tenant).evidence();
  }
}
