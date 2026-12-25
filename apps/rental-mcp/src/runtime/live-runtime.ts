// Task 014A: wires the complete rental lifecycle for PAYG_PAYMENT_MODE=live (Algorand TestNet only).
//
//   RentalLifecycle ─ PaymentCoordinator ─ GuardedSigner(KeystoreSigningBackend(UnlockedKey), FilePolicySource)
//                   │                    ├ chain        = AlgodChainParamsSource   (TestNet genesis verified on every view)
//                   │                    ├ chainEvidence = IndexerChainEvidence    (owner resolution of ambiguous claims)
//                   │                    └ signerAudit  = the keystore backend     (in-process audit only)
//                   └ X402ProviderSubmitter(journal, lifecycle.transport())
//
// The payment core (apps/rental-mcp/src/payments/**) is used exactly as in mock mode; only the
// signing backend and the chain sources differ. This module never reads a key itself: it receives an
// UnlockedKey the operator unlocked (see openUnlockChannel). It never talks to a facilitator: the
// provider settles and confirms on chain; the MCP only reads algod (chain params, readiness) and the
// indexer (independent evidence).
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import type { LiveSettings, McpConfig } from "../config.ts";
import { RentalLifecycle } from "../lifecycle.ts";
import type { Logger, Redactor } from "../log.ts";
import {
  FilePolicySource,
  GuardedSigner,
  IndexerChainEvidence,
  KeystoreSigningBackend,
  PaymentAuthority,
  PaymentCoordinator,
  PaymentJournal,
  readPassphraseFromFd,
  registerJournalSecrets,
  TESTNET_CAIP2,
  type UnlockedKey,
  X402ProviderSubmitter,
} from "../payments/index.ts";
import { AlgodChainParamsSource, type FetchLike, HttpIndexerSearchClient, UsdcAccountReadiness } from "../payments/live/index.ts";
import type { SecretsStore } from "../secrets-store.ts";

/** Conservative TestNet limits for the vertical slice (not configurable from the environment). */
export const LIVE_LIMITS = Object.freeze({
  /** A stalled node (anchor block older than this) is refused. */
  maxAnchorAgeSec: 60,
  /** TestNet's suggested fee-per-byte is normally 0; anything above this is refused as congestion. */
  maxFeePerByte: 10n,
  /** µALGO the payer must hold above its min-balance. Fees are sponsored by the facilitator (P26). */
  feeReserve: 0n,
});

export class LiveRuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Read the keystore passphrase from the operator's channel. The returned buffer is unpooled; the
 * caller hands it to unlockKeystore(), which zeroizes it. A FIFO must be a FIFO owned by this user
 * with no group/other permissions; opening it blocks until the operator writes (e.g.
 * `read -rs P && printf '%s\n' "$P" > "$FIFO"` in another terminal).
 */
export function openUnlockChannel(unlock: LiveSettings["unlock"]): Buffer {
  if (unlock.kind === "fd") return readPassphraseFromFd(unlock.fd);
  const st = lstatSync(unlock.path);
  if (!st.isFIFO()) throw new LiveRuntimeError("UNLOCK_FIFO_INVALID", "PAYG_UNLOCK_FIFO is not a FIFO (create it with mkfifo -m 600)");
  if (typeof process.getuid === "function" && st.uid !== process.getuid())
    throw new LiveRuntimeError("UNLOCK_FIFO_INVALID", "PAYG_UNLOCK_FIFO is not owned by this user");
  if ((st.mode & 0o077) !== 0)
    throw new LiveRuntimeError("UNLOCK_FIFO_INVALID", "PAYG_UNLOCK_FIFO must not be accessible to group/other (mode 600)");
  const fd = openSync(unlock.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFIFO()) throw new LiveRuntimeError("UNLOCK_FIFO_INVALID", "PAYG_UNLOCK_FIFO changed while opening");
    return readPassphraseFromFd(fd);
  } finally {
    closeSync(fd);
  }
}

export interface LiveRuntimeDeps {
  /** Injected for offline tests (stubbed algod/indexer); production uses the guarded global fetch. */
  fetchImpl?: FetchLike;
  /** Test-only: fetch used for the (loopback) provider and device calls. */
  providerFetchImpl?: typeof fetch;
  nowSec?: () => number;
}

export function createLivePaymentRuntime(
  cfg: McpConfig,
  store: SecretsStore,
  log: Logger,
  redactor: Redactor,
  key: UnlockedKey,
  deps: LiveRuntimeDeps = {},
) {
  if (cfg.paymentMode !== "live" || !cfg.live)
    throw new LiveRuntimeError("LIVE_MODE_REQUIRED", "live payment runtime requires PAYG_PAYMENT_MODE=live");
  if (!cfg.deviceUrl) throw new LiveRuntimeError("DEVICE_URL_REQUIRED", "live payment runtime requires a device URL");
  if (key.locked) throw new LiveRuntimeError("KEY_LOCKED", "the keystore key is locked");
  if (key.address !== cfg.live.payerAddress)
    throw new LiveRuntimeError("PAYER_MISMATCH", "the unlocked keystore address is not PAYG_PAYER_ADDRESS");
  const nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const { algodUrl, indexerUrl } = cfg.live;
  const fetchImpl = deps.fetchImpl;

  const chainParams = new AlgodChainParamsSource({
    algodUrl,
    timeoutMs: cfg.timeoutMs,
    maxAnchorAgeSec: LIVE_LIMITS.maxAnchorAgeSec,
    maxFeePerByte: LIVE_LIMITS.maxFeePerByte,
    fetchImpl,
    nowSec,
  });
  const chainEvidence = new IndexerChainEvidence(new HttpIndexerSearchClient({ indexerUrl, timeoutMs: cfg.timeoutMs, fetchImpl }));
  const readiness = new UsdcAccountReadiness({
    algodUrl,
    timeoutMs: cfg.timeoutMs,
    params: chainParams,
    feeReserve: LIVE_LIMITS.feeReserve,
    fetchImpl,
  });

  const backend = new KeystoreSigningBackend(key);
  const journal = new PaymentJournal(cfg.home, cfg.providerUrl, { onLoad: registerJournalSecrets(redactor) });
  const policy = new FilePolicySource(cfg.home);
  const authority = new PaymentAuthority();
  const lifecycle = new RentalLifecycle({
    store,
    providerUrl: cfg.providerUrl,
    deviceUrl: cfg.deviceUrl,
    journal,
    network: TESTNET_CAIP2,
    nowSec,
    log,
    redactor,
    timeoutMs: cfg.timeoutMs,
    fetchImpl: deps.providerFetchImpl,
  });
  const coordinator = new PaymentCoordinator({
    journal,
    policy,
    authority,
    signer: new GuardedSigner(backend, policy, authority.verifier(), nowSec),
    submitter: new X402ProviderSubmitter(journal, lifecycle.transport()),
    binding: { providerUrl: cfg.providerUrl, network: TESTNET_CAIP2, payer: key.address },
    sessionId: `mcp-live-${process.pid}-${nowSec()}`,
    nowSec,
    log,
    redactor,
    chain: chainParams,
    signerAudit: backend,
    chainEvidence,
  });
  lifecycle.useCoordinator(coordinator);
  return { payer: key.address, backend, journal, coordinator, lifecycle, chainParams, chainEvidence, readiness };
}

/** Hosts the live MCP may reach besides loopback: exactly the configured algod and indexer. */
export const liveAllowedHosts = (live: LiveSettings) => [...new Set([new URL(live.algodUrl).hostname, new URL(live.indexerUrl).hostname])];
