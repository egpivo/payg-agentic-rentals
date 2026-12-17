// Read-only Algorand lookups used by the reconciler. Never submits anything.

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
  | { status: "pending" } // in the node's transaction pool
  | { status: "not_found"; nodeRound: number; indexerRound: number }
  | { status: "error"; reason: string };

export interface ChainClient {
  lookup(txId: string): Promise<TxLookup>;
}

/** algod (pending pool + current round) + indexer (confirmed history). */
export class AlgorandChainClient implements ChainClient {
  constructor(
    private readonly algodUrl: string,
    private readonly indexerUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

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

  async lookup(txId: string): Promise<TxLookup> {
    try {
      const idx = await this.get(`${this.indexerUrl}/v2/transactions/${encodeURIComponent(txId)}`);
      if (idx.status === 200 && idx.body?.transaction) {
        const t = idx.body.transaction;
        const axfer = t["asset-transfer-transaction"] ?? {};
        return {
          status: "found",
          tx: {
            txId: t.id,
            confirmedRound: Number(t["confirmed-round"]),
            roundTime: Number(t["round-time"]),
            sender: t.sender,
            receiver: axfer.receiver ?? "",
            assetId: String(axfer["asset-id"] ?? ""),
            amount: BigInt(axfer.amount ?? 0),
          },
        };
      }
      if (idx.status !== 404) return { status: "error", reason: `indexer_${idx.status}` };

      const pending = await this.get(`${this.algodUrl}/v2/transactions/pending/${encodeURIComponent(txId)}`);
      if (pending.status === 200) {
        // Confirmed in the node but not yet indexed, or still in the pool: not absent either way.
        return { status: "pending" };
      }
      if (pending.status !== 404) return { status: "error", reason: `algod_pending_${pending.status}` };

      const [node, health] = await Promise.all([this.get(`${this.algodUrl}/v2/status`), this.get(`${this.indexerUrl}/health`)]);
      const nodeRound = Number(node.body?.["last-round"]);
      const indexerRound = Number(health.body?.round);
      if (!Number.isFinite(nodeRound) || !Number.isFinite(indexerRound)) {
        return { status: "error", reason: "round_unavailable" };
      }
      return { status: "not_found", nodeRound, indexerRound };
    } catch (e) {
      return { status: "error", reason: (e as Error).message.slice(0, 200) };
    }
  }
}
