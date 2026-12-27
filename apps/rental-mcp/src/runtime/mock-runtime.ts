// Task 010.1 (Gate D1): wires the complete rental lifecycle for PAYG_PAYMENT_MODE=mock.
//
//   RentalLifecycle ─ PaymentCoordinator ─ GuardedSigner(EphemeralMockSigningBackend, FilePolicySource)
//                   └ X402ProviderSubmitter(journal, lifecycle.transport())
//
// The payment core (apps/rental-mcp/src/payments/**) is used as is. Spending policy is read from
// <PAYG_MCP_HOME>/policy.json (no policy → every payment is denied). The journal lives in the same
// home. Only loopback endpoints are reachable (see network-guard.ts).
import type { McpConfig } from "../config.ts";
import { RentalLifecycle } from "../lifecycle.ts";
import type { Logger, Redactor } from "../log.ts";
import {
  FilePolicySource,
  GuardedSigner,
  PaymentAuthority,
  PaymentCoordinator,
  PaymentJournal,
  registerJournalSecrets,
  X402ProviderSubmitter,
} from "../payments/index.ts";
import type { SecretsStore } from "../secrets-store.ts";
import { MOCK_NETWORK } from "./mock-constants.ts";
import { EphemeralMockSigningBackend, MockChainParams } from "./mock-signing.ts";

/** CAIP-2 id of Algorand TestNet (defined in mock-constants.ts, Task 015 CF-2; re-exported unchanged). */
export { MOCK_NETWORK };

export function createMockPaymentRuntime(cfg: McpConfig, store: SecretsStore, log: Logger, redactor: Redactor) {
  if (cfg.paymentMode !== "mock") throw new Error("mock payment runtime requires PAYG_PAYMENT_MODE=mock");
  if (!cfg.deviceUrl) throw new Error("mock payment runtime requires a device URL");
  const nowSec = () => Math.floor(Date.now() / 1000);
  const backend = new EphemeralMockSigningBackend((e) => log.info("mock_signer.signed", e));
  const journal = new PaymentJournal(cfg.home, cfg.providerUrl, { onLoad: registerJournalSecrets(redactor) });
  const policy = new FilePolicySource(cfg.home);
  const authority = new PaymentAuthority();
  const lifecycle = new RentalLifecycle({
    store,
    providerUrl: cfg.providerUrl,
    deviceUrl: cfg.deviceUrl,
    journal,
    network: MOCK_NETWORK,
    nowSec,
    log,
    redactor,
    timeoutMs: cfg.timeoutMs,
  });
  const coordinator = new PaymentCoordinator({
    journal,
    policy,
    authority,
    signer: new GuardedSigner(backend, policy, authority.verifier(), nowSec),
    submitter: new X402ProviderSubmitter(journal, lifecycle.transport()),
    binding: { providerUrl: cfg.providerUrl, network: MOCK_NETWORK, payer: backend.address },
    sessionId: `mcp-${process.pid}-${nowSec()}`,
    nowSec,
    log,
    redactor,
    chain: new MockChainParams(nowSec),
  });
  lifecycle.useCoordinator(coordinator);
  return { payer: backend.address, backend, journal, coordinator, lifecycle };
}
