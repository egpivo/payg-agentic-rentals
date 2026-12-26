// Indexer txid lookup + next-token (PR #45 evidence). Algonode includes next-token on txid lookups
// even with a single result. The ONLY tolerated case: txid lookup, exactly 1 result, result id ==
// queried txid. Everything else carrying next-token stays rejected (→ unknown).
// OFFLINE: an injected fetch serves canned JSON; no indexer/algod/TestNet/MainNet is contacted,
// no wallet, key or signing is involved.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { IndexerChainEvidence, TESTNET_GENESIS_HASH_B64 } from "../src/payments/index.ts";
import { type FetchLike, HttpIndexerSearchClient, txidLookupIgnoresNextToken } from "../src/payments/live/index.ts";
import { intent } from "./payment-fixtures.ts";

// Shape copied from docs/operations/evidence/e1/indexer-txid-search-next-token.json (PR #45).
const TXID = "5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ";
const OTHER = "Q".repeat(52);
const FIRST = "70587429";
const LAST = "70587441";
const tx = (id: string) => ({
  "asset-transfer-transaction": {
    amount: 50000,
    "asset-id": 10458941,
    "close-amount": 0,
    receiver: "YB4JVEWAP3ORR63VPKMG6WGGW6SJGKUE3SCAGB3PQDO3IRNLIBLIBSBIRQ",
  },
  "confirmed-round": 70587431,
  fee: 0,
  "first-valid": 70587429,
  "genesis-hash": TESTNET_GENESIS_HASH_B64,
  "genesis-id": "testnet-v1.0",
  id,
  "intra-round-offset": 1,
  "last-valid": 70587441,
  sender: "JJKAINRZUJIYXIONO6LQMR5OIP7ZHF7T5X2CVMVDBNMFCORKD3UWQXEXUA",
  "tx-type": "axfer",
});
const searchBody = (transactions: unknown[]) => ({ "current-round": 70587516, "next-token": "JxQ1BAAAAAABAAAA", transactions });

function fakeFetch(search: unknown): { fetchImpl: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    const path = new URL(url).pathname;
    if (path === "/health") return json({ round: 70587516, "is-migrating": false, "db-available": true });
    if (path === "/v2/blocks/70587516") return json({ "genesis-hash": TESTNET_GENESIS_HASH_B64, round: 70587516 });
    if (path === "/v2/transactions") return json(search);
    return new Response(JSON.stringify({ message: "no route" }), { status: 404 });
  };
  return { fetchImpl, urls };
}

async function observe(search: unknown) {
  const { fetchImpl, urls } = fakeFetch(search);
  const client = new HttpIndexerSearchClient({ indexerUrl: "https://indexer.invalid", timeoutMs: 500, fetchImpl });
  const o = await new IndexerChainEvidence(client).observe({ intent: intent(), txId: TXID, firstValidRound: FIRST, lastValidRound: LAST });
  return { o, urls };
}

describe("indexer txid lookup with next-token (PR #45)", () => {
  test("single matching result with next-token → accepted (present)", async () => {
    const { o, urls } = await observe(searchBody([tx(TXID)]));
    assert.deepEqual(o, { status: "present", observedRound: "70587516", searchedFromRound: FIRST, searchedToRound: LAST });
    const q = new URL(urls.at(-1)!).searchParams;
    assert.equal(q.get("txid"), TXID, "it is a txid lookup");
  });

  test("0 results with next-token → unknown (never absent)", async () => {
    assert.equal((await observe(searchBody([]))).o.status, "unknown");
  });

  test("1 result with mismatched id + next-token → rejected (unknown)", async () => {
    assert.equal((await observe(searchBody([tx(OTHER)]))).o.status, "unknown");
    assert.equal((await observe(searchBody([{ ...tx(TXID), id: undefined }]))).o.status, "unknown");
  });

  test(">1 results with next-token → rejected (unknown), even if one matches", async () => {
    assert.equal((await observe(searchBody([tx(TXID), tx(TXID)]))).o.status, "unknown");
    assert.equal((await observe(searchBody([tx(TXID), tx(OTHER)]))).o.status, "unknown");
  });

  test("searchTransactions throws on every rejected next-token case", async () => {
    for (const body of [searchBody([]), searchBody([tx(OTHER)]), searchBody([tx(TXID), tx(TXID)])]) {
      const { fetchImpl } = fakeFetch(body);
      const client = new HttpIndexerSearchClient({ indexerUrl: "https://indexer.invalid", timeoutMs: 500, fetchImpl });
      await assert.rejects(
        client.searchTransactions({ txid: TXID, minRound: BigInt(FIRST), maxRound: BigInt(LAST) }),
        /paginated\/partial/,
      );
    }
  });

  test("predicate: non-txid query with next-token → rejected", () => {
    const body = searchBody([tx(TXID)]);
    assert.equal(txidLookupIgnoresNextToken(TXID, body), true);
    assert.equal(txidLookupIgnoresNextToken(undefined, body), false);
    assert.equal(txidLookupIgnoresNextToken("", body), false);
    assert.equal(txidLookupIgnoresNextToken("not-a-txid", body), false);
    assert.equal(txidLookupIgnoresNextToken(TXID, searchBody([])), false);
    assert.equal(txidLookupIgnoresNextToken(TXID, searchBody([tx(OTHER)])), false);
    assert.equal(txidLookupIgnoresNextToken(TXID, searchBody([tx(TXID), tx(TXID)])), false);
    assert.equal(txidLookupIgnoresNextToken(TXID, { transactions: "x" }), false);
  });
});
