// Live network adapters (Task 005.7). Assembled only by createLiveAdapters() from an explicit
// configuration; never selected by default anywhere.

import { TESTNET_CAIP2 } from "../keystore.ts";
import { IndexerChainEvidence } from "../live-evidence.ts";
import { AlgodChainParamsSource } from "./algod-params.ts";
import { HttpFacilitatorAdapter } from "./facilitator.ts";
import { checkTimeout, type FetchLike } from "./http.ts";
import { HttpIndexerSearchClient } from "./indexer.ts";
import { HttpProviderTransport } from "./provider-transport.ts";
import { UsdcAccountReadiness } from "./usdc-account.ts";

export * from "./algod-params.ts";
export * from "./facilitator.ts";
export * from "./http.ts";
export * from "./indexer.ts";
export * from "./provider-transport.ts";
export * from "./usdc-account.ts";

export interface LiveAdaptersConfig {
  /** Must be exactly the Algorand TestNet CAIP-2 id. */
  network: string;
  /** Explicit opt-in marker: the caller states it wants LIVE adapters. */
  live: true;
  algodUrl: string;
  indexerUrl: string;
  facilitatorUrl: string;
  providerUrls: string[];
  timeoutMs: number;
  maxAnchorAgeSec: number;
  maxFeePerByte: bigint;
  feeReserve: bigint;
  renterKeyFor: (rentalId: string) => string | undefined;
  onActivated?: (rentalId: string, body: unknown) => void;
  fetchImpl?: FetchLike;
}

/**
 * Build the live adapters. Refuses unless network is TestNet and `live: true` is explicit; every
 * URL and the timeout are required (no defaults, no public-endpoint fallback, no MainNet). Network
 * identity is verified on use (algod: every view(); indexer: every search), not trusted from config.
 */
export function createLiveAdapters(cfg: LiveAdaptersConfig) {
  if (cfg?.live !== true) throw new Error("live adapters must be requested explicitly (live: true)");
  if (cfg.network !== TESTNET_CAIP2) throw new Error("live adapters support Algorand TestNet only");
  for (const k of ["algodUrl", "indexerUrl", "facilitatorUrl"] as const) {
    if (typeof cfg[k] !== "string" || cfg[k].length === 0) throw new Error(`${k} is required`);
  }
  checkTimeout(cfg.timeoutMs, "live adapters");
  const fetchImpl = cfg.fetchImpl;
  const chainParams = new AlgodChainParamsSource({
    algodUrl: cfg.algodUrl,
    timeoutMs: cfg.timeoutMs,
    maxAnchorAgeSec: cfg.maxAnchorAgeSec,
    maxFeePerByte: cfg.maxFeePerByte,
    fetchImpl,
  });
  const indexer = new HttpIndexerSearchClient({ indexerUrl: cfg.indexerUrl, timeoutMs: cfg.timeoutMs, fetchImpl });
  return {
    chainParams,
    indexer,
    chainEvidence: new IndexerChainEvidence(indexer),
    transport: new HttpProviderTransport({
      timeoutMs: cfg.timeoutMs,
      allowedProviderUrls: cfg.providerUrls,
      renterKeyFor: cfg.renterKeyFor,
      onActivated: cfg.onActivated,
      fetchImpl,
    }),
    facilitator: new HttpFacilitatorAdapter({ facilitatorUrl: cfg.facilitatorUrl, timeoutMs: cfg.timeoutMs, fetchImpl }),
    readiness: new UsdcAccountReadiness({
      algodUrl: cfg.algodUrl,
      timeoutMs: cfg.timeoutMs,
      params: chainParams,
      feeReserve: cfg.feeReserve,
      fetchImpl,
    }),
  };
}
