// Live chain-evidence adapter (Task 005.5, module 5): the decision logic of a ChainEvidence source
// backed by an Algorand indexer, implementing the Gate A1.1 requirements
// (docs/architecture/payment-authorization.md §6e). The indexer client is INJECTED; no real client
// is wired here and nothing in this module makes a network call.
//
// One query per observation, one consistent backend view:
//   search transactions by txid with min-round = firstValid and max-round = lastValid; the SAME
//   response carries the indexer's own current-round (the round it is synchronized through).
// The adapter reports a raw observation; askChain() (evidence.ts) classifies it. It never:
//   - infers absence from an HTTP status (a 404 or any throw → unknown);
//   - reports a range it did not query (searched bounds are exactly the query bounds);
//   - uses wall-clock time;
//   - answers anything but unknown on an inconsistent response (malformed round, a hit with
//     another txid, a hit outside the queried range, a current-round below a returned hit).
// A lagging indexer (current-round < lastValid) yields an honest "absent" with that round, which
// askChain classifies as absent_window_open / unknown, never absent_final.
import type { ChainEvidence, ChainObservation } from "./evidence.ts";
import type { PaymentIntent } from "./intent.ts";
import { MAINNET_GENESIS_HASH_B64, TESTNET_CAIP2, TESTNET_GENESIS_HASH_B64 } from "./keystore.ts";

/** Minimal indexer surface (GET /v2/transactions?txid=&min-round=&max-round=). */
export interface IndexerSearchClient {
  /** Genesis hash of the network the client is configured for (checked once at construction). */
  readonly genesisHashB64: string;
  searchTransactions(q: { txid: string; minRound: bigint; maxRound: bigint }): Promise<{
    currentRound: unknown;
    transactions: unknown;
  }>;
}

const UNKNOWN: ChainObservation = { status: "unknown", observedRound: null, searchedFromRound: null, searchedToRound: null };
const ROUND = /^(0|[1-9][0-9]{0,19})$/;
const asRound = (v: unknown): bigint | null => {
  if (typeof v === "bigint") return v >= 0n ? v : null;
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === "string" && ROUND.test(v)) return BigInt(v);
  return null;
};

export class IndexerChainEvidence implements ChainEvidence {
  constructor(private readonly client: IndexerSearchClient) {
    if (client.genesisHashB64 === MAINNET_GENESIS_HASH_B64) throw new Error("MainNet indexers are refused");
    if (client.genesisHashB64 !== TESTNET_GENESIS_HASH_B64) throw new Error("indexer is not for Algorand TestNet");
  }

  async observe(q: { intent: PaymentIntent; txId: string; firstValidRound: string; lastValidRound: string }): Promise<ChainObservation> {
    if (q.intent.network !== TESTNET_CAIP2) return UNKNOWN;
    if (!ROUND.test(q.firstValidRound) || !ROUND.test(q.lastValidRound)) return UNKNOWN;
    const from = BigInt(q.firstValidRound);
    const to = BigInt(q.lastValidRound);
    if (to < from || !q.txId) return UNKNOWN;
    let res: Awaited<ReturnType<IndexerSearchClient["searchTransactions"]>>;
    try {
      res = await this.client.searchTransactions({ txid: q.txId, minRound: from, maxRound: to });
    } catch {
      return UNKNOWN; // includes 404: never absence
    }
    const current = asRound(res?.currentRound);
    if (current === null || !Array.isArray(res.transactions)) return UNKNOWN;
    const range = { searchedFromRound: from.toString(), searchedToRound: to.toString() };
    if (res.transactions.length === 0) return { status: "absent", observedRound: current.toString(), ...range };
    for (const t of res.transactions as { id?: unknown; confirmedRound?: unknown }[]) {
      const cr = asRound(t?.confirmedRound);
      if (t?.id !== q.txId || cr === null || cr < from || cr > to || cr > current) return UNKNOWN;
    }
    return { status: "present", observedRound: current.toString(), ...range };
  }
}
