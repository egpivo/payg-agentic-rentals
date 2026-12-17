// Read-only Algorand lookups used to confirm payments and resolve unknown outcomes.
// Never submits anything.
//
// Network identity (Task 004.1): evidence is only returned from endpoints proven to serve
// the expected network, by genesis hash:
//   algod   GET /v2/transactions/params  → "genesis-hash" (required field), "last-round"
//   indexer GET /health                  → "round", "is-migrating", "db-available" (no network identity)
//   indexer GET /v2/blocks/{round}       → "genesis-hash" (required field of Block)
// Field names are taken from the algod/indexer models shipped in the pinned
// @algorandfoundation/algokit-utils (transaction-parameters-response, health-check, indexer block).
//
// Transaction evidence (Task 004.2): one observation, the indexer transaction search
//   indexer GET /v2/transactions?txid={txid} → "current-round", "transactions" (TransactionsResponse)
// An empty list is absence evidence only together with the "current-round" of THAT SAME response:
// it is the round at which that backend computed the empty result. No separately fetched round
// (health, earlier call, cache) is used for the indexer side of an absence decision.
// Limitation: the search response carries no network identity for an empty result, so the
// genesis check is still a separate request and could, behind a load balancer, reach another
// backend. Identity is checked on every lookup and fails closed, but that risk is not eliminated.

export interface ChainTx {
  txId: string;
  confirmedRound: number;
  roundTime: number;
  sender: string;
  receiver: string;
  assetId: string;
  amount: bigint;
}

export type TxLookup =
  | { status: "found"; tx: ChainTx }
  | { status: "pending" } // known to the node (pool or recently confirmed), not indexed yet
  | { status: "not_found"; nodeRound: number; indexerRound: number }
  | { status: "error"; reason: string };

export interface ChainClient {
  lookup(txId: string): Promise<TxLookup>;
}

export type IdentityResult = { ok: true; nodeRound: number; indexerRound: number } | { ok: false; reason: string };

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** algod + indexer, both pinned to one genesis hash. Any identity doubt fails closed. */
export class AlgorandChainClient implements ChainClient {
  constructor(
    private readonly algodUrl: string,
    private readonly indexerUrl: string,
    /** base64 genesis hash of the intended network, e.g. ALGORAND_TESTNET_GENESIS_HASH. */
    private readonly expectedGenesisHash: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {
    if (!expectedGenesisHash) throw new Error("expectedGenesisHash is required");
  }

  private async get(url: string): Promise<{ status: number; body: any }> {
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }

  /** Prove both endpoints serve the expected network and return their current rounds. */
  async verifyIdentity(): Promise<IdentityResult> {
    try {
      const params = await this.get(`${this.algodUrl}/v2/transactions/params`);
      if (params.status !== 200) return { ok: false, reason: `algod_params_${params.status}` };
      const algodGenesis = params.body?.["genesis-hash"];
      if (typeof algodGenesis !== "string" || algodGenesis.length === 0) return { ok: false, reason: "algod_genesis_missing" };
      if (algodGenesis !== this.expectedGenesisHash) return { ok: false, reason: "algod_wrong_network" };
      const nodeRound = params.body?.["last-round"];
      if (!isInt(nodeRound)) return { ok: false, reason: "algod_round_missing" };

      const health = await this.get(`${this.indexerUrl}/health`);
      if (health.status !== 200) return { ok: false, reason: `indexer_health_${health.status}` };
      const indexerRound = health.body?.round;
      if (!isInt(indexerRound)) return { ok: false, reason: "indexer_round_missing" };
      if (health.body?.["is-migrating"] !== false) return { ok: false, reason: "indexer_migrating_or_unknown" };
      if (health.body?.["db-available"] !== true) return { ok: false, reason: "indexer_db_unavailable_or_unknown" };

      const block = await this.get(`${this.indexerUrl}/v2/blocks/${indexerRound}`);
      if (block.status !== 200) return { ok: false, reason: `indexer_identity_unavailable_${block.status}` };
      const idxGenesis = block.body?.["genesis-hash"];
      if (typeof idxGenesis !== "string" || idxGenesis.length === 0) return { ok: false, reason: "indexer_genesis_missing" };
      if (idxGenesis !== this.expectedGenesisHash) return { ok: false, reason: "indexer_wrong_network" };
      if (block.body?.round !== indexerRound) return { ok: false, reason: "indexer_block_round_mismatch" };
      return { ok: true, nodeRound, indexerRound };
    } catch (e) {
      return { ok: false, reason: `identity_error:${(e as Error).message}`.slice(0, 200) };
    }
  }

  async lookup(txId: string): Promise<TxLookup> {
    const id = await this.verifyIdentity();
    if (!id.ok) return { status: "error", reason: `network_identity:${id.reason}` };
    try {
      const idx = await this.get(`${this.indexerUrl}/v2/transactions?txid=${encodeURIComponent(txId)}`);
      if (idx.status !== 200) return { status: "error", reason: `indexer_search_${idx.status}` };
      const currentRound = idx.body?.["current-round"];
      const txs = idx.body?.transactions;
      if (!isInt(currentRound)) return { status: "error", reason: "indexer_current_round_missing" };
      if (!Array.isArray(txs)) return { status: "error", reason: "indexer_transactions_missing" };
      if (txs.length > 1) return { status: "error", reason: "indexer_multiple_results" };
      if (txs.length === 1) {
        const t = txs[0];
        const axfer = t?.["asset-transfer-transaction"];
        if (
          !t ||
          t.id !== txId ||
          t["tx-type"] !== "axfer" ||
          !axfer ||
          !isInt(t["confirmed-round"]) ||
          !isInt(t["round-time"]) ||
          typeof t.sender !== "string" ||
          typeof axfer.receiver !== "string" ||
          !isInt(axfer["asset-id"]) ||
          !(isInt(axfer.amount) || typeof axfer.amount === "bigint")
        ) {
          return { status: "error", reason: "indexer_tx_malformed" };
        }
        // Optional in the indexer model; if present it must match too.
        if (t["genesis-hash"] !== undefined && t["genesis-hash"] !== this.expectedGenesisHash) {
          return { status: "error", reason: "indexer_tx_wrong_network" };
        }
        return {
          status: "found",
          tx: {
            txId: t.id,
            confirmedRound: t["confirmed-round"],
            roundTime: t["round-time"],
            sender: t.sender,
            receiver: axfer.receiver,
            assetId: String(axfer["asset-id"]),
            amount: BigInt(axfer.amount),
          },
        };
      }

      // Explicitly empty list at currentRound. Ask algod whether it still knows the tx.
      const pending = await this.get(`${this.algodUrl}/v2/transactions/pending/${encodeURIComponent(txId)}`);
      if (pending.status === 200) return { status: "pending" };
      if (pending.status !== 404) return { status: "error", reason: `algod_pending_${pending.status}` };
      // indexerRound is the round of the very response that returned the empty list.
      return { status: "not_found", nodeRound: id.nodeRound, indexerRound: currentRound };
    } catch (e) {
      return { status: "error", reason: (e as Error).message.slice(0, 200) };
    }
  }
}

/** Full identity check of on-chain evidence against a recorded payment. */
export function matchesPayment(t: ChainTx, p: Record<string, any>): boolean {
  return t.txId === p.tx_id && t.sender === p.payer && t.receiver === p.pay_to && t.assetId === p.asa_id && t.amount === BigInt(p.amount);
}
