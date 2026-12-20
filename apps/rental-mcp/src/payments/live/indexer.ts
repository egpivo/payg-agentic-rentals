// HTTP IndexerSearchClient (Task 005.7, component 3) for IndexerChainEvidence (live-evidence.ts).
// Preserves the Gate A1.1 authoritative-absence rules: this client NEVER produces absence itself.
// It returns the raw search result of ONE request; every doubt is a throw, which
// IndexerChainEvidence turns into "unknown":
//   - network identity: before each search, GET /health (round, is-migrating=false, db-available=true)
//     and GET /v2/blocks/{round} (genesis-hash must be TestNet; MainNet refused) — fail closed;
//   - search: GET /v2/transactions?txid=&min-round=&max-round= ; the current-round used for the
//     absence decision is the one in THAT SAME response (never the health round);
//   - any non-200 (including 404), timeout, redirect, non-JSON → throw (unknown, never absent);
//   - a paginated/partial answer (next-token present) → throw (unknown);
//   - a lagging indexer is returned honestly (its current-round); askChain classifies it as
//     absent_window_open/unknown until current-round > lastValid.

import { MAINNET_GENESIS_HASH_B64, TESTNET_GENESIS_HASH_B64 } from "../keystore.ts";
import type { IndexerSearchClient } from "../live-evidence.ts";
import { asUint, checkBaseUrl, checkTimeout, defaultFetch, type FetchLike, requestJson } from "./http.ts";

export interface IndexerConfig {
  indexerUrl: string;
  timeoutMs: number;
  fetchImpl?: FetchLike;
}

export class IndexerIdentityError extends Error {
  override readonly name = "IndexerIdentityError";
}

export class HttpIndexerSearchClient implements IndexerSearchClient {
  readonly genesisHashB64 = TESTNET_GENESIS_HASH_B64;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(cfg: IndexerConfig) {
    this.url = checkBaseUrl(cfg.indexerUrl, "indexer");
    this.timeoutMs = checkTimeout(cfg.timeoutMs, "indexer");
    this.fetchImpl = cfg.fetchImpl ?? defaultFetch;
  }

  private async get(path: string): Promise<any> {
    const r = await requestJson(this.fetchImpl, `${this.url}${path}`, this.timeoutMs);
    if (r.status !== 200) throw new Error(`indexer ${path.split("?")[0]} returned ${r.status}`);
    if (!r.body || typeof r.body !== "object" || Array.isArray(r.body)) throw new Error("indexer body is not an object");
    return r.body;
  }

  async verifyIdentity(): Promise<void> {
    const h = await this.get("/health");
    const round = asUint(h.round);
    if (round === null) throw new IndexerIdentityError("indexer health round missing");
    if (h["is-migrating"] !== false || h["db-available"] !== true) throw new IndexerIdentityError("indexer not healthy");
    const b = await this.get(`/v2/blocks/${round}`);
    if (b["genesis-hash"] === MAINNET_GENESIS_HASH_B64) throw new IndexerIdentityError("MainNet indexer refused");
    if (b["genesis-hash"] !== TESTNET_GENESIS_HASH_B64) throw new IndexerIdentityError("indexer is not Algorand TestNet");
    if (asUint(b.round) !== round) throw new IndexerIdentityError("indexer block round mismatch");
  }

  async searchTransactions(q: { txid: string; minRound: bigint; maxRound: bigint }) {
    if (!/^[A-Z2-7]{52}$/.test(q.txid)) throw new Error("txid is malformed");
    await this.verifyIdentity();
    const qs = `txid=${encodeURIComponent(q.txid)}&min-round=${q.minRound}&max-round=${q.maxRound}`;
    const body = await this.get(`/v2/transactions?${qs}`);
    if (body["next-token"] !== undefined && body["next-token"] !== null && body["next-token"] !== "")
      throw new Error("indexer answer is paginated/partial");
    const txs = body.transactions;
    return {
      currentRound: body["current-round"],
      transactions: Array.isArray(txs)
        ? txs.map((t: any) => ({
            id: t?.id,
            confirmedRound: t?.["confirmed-round"],
            ...(t?.["genesis-hash"] !== undefined && t["genesis-hash"] !== TESTNET_GENESIS_HASH_B64 ? { id: undefined } : {}),
          }))
        : txs,
    };
  }
}
