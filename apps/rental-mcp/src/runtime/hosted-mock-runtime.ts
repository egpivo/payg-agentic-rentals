// Task 015 CF-4 (design §3.1, §3.4, §3.5, §4.2 "mock-runtime.ts: Workers variant"): the MOCK payment
// runtime of a hosted MCP, built inside the renter's RenterDO. Same wiring as createMockPaymentRuntime
// (mock-runtime.ts, unchanged for Node):
//
//   RentalLifecycle ─ PaymentCoordinator ─ GuardedSigner(backend, FilePolicySource)
//                   └ X402ProviderSubmitter(journal, lifecycle.transport())
//
// Differences, all outside apps/rental-mcp/src/payments/ (which is used as is):
// - the signing backend is passed in (the RenterDO passes PersistentMockSigningBackend, the sealed
//   per-renter MOCK key; the negative-control test passes the ephemeral one);
// - every request goes through an injected fetch (the RenterDO's tenant-confined ROUTER fetch), never
//   the global fetch (refused on Workers);
// - the coordinator's session id comes from the caller (no process.pid on Workers).
// The journal and the policy use ProtectedJsonFile; on Workers that module is replaced at bundle time
// by the DO-storage implementation (apps/cloudflare/src/mcp/do-protected-file.ts).
import { RentalLifecycle } from "../lifecycle.ts";
import type { Logger, Redactor } from "../log.ts";
import {
  FilePolicySource,
  GuardedSigner,
  PaymentAuthority,
  PaymentCoordinator,
  PaymentJournal,
  registerJournalSecrets,
  type SigningBackend,
  X402ProviderSubmitter,
} from "../payments/index.ts";
import type { SecretsStore } from "../secrets-store.ts";
import { MOCK_NETWORK } from "./mock-constants.ts";
import { MockChainParams } from "./mock-signing.ts";

export interface HostedMockRuntimeDeps {
  home: string;
  providerUrl: string;
  deviceUrl: string;
  store: SecretsStore;
  backend: SigningBackend & { readonly address: string };
  fetchImpl: typeof fetch;
  timeoutMs: number;
  sessionId: string;
  log: Logger;
  redactor: Redactor;
  nowSec?: () => number;
}

export function createHostedMockPaymentRuntime(d: HostedMockRuntimeDeps) {
  const nowSec = d.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const journal = new PaymentJournal(d.home, d.providerUrl, { onLoad: registerJournalSecrets(d.redactor) });
  const policy = new FilePolicySource(d.home);
  const authority = new PaymentAuthority();
  const lifecycle = new RentalLifecycle({
    store: d.store,
    providerUrl: d.providerUrl,
    deviceUrl: d.deviceUrl,
    journal,
    network: MOCK_NETWORK,
    nowSec,
    log: d.log,
    redactor: d.redactor,
    timeoutMs: d.timeoutMs,
    fetchImpl: d.fetchImpl,
  });
  const coordinator = new PaymentCoordinator({
    journal,
    policy,
    authority,
    signer: new GuardedSigner(d.backend, policy, authority.verifier(), nowSec),
    submitter: new X402ProviderSubmitter(journal, lifecycle.transport()),
    binding: { providerUrl: d.providerUrl, network: MOCK_NETWORK, payer: d.backend.address },
    sessionId: d.sessionId,
    nowSec,
    log: d.log,
    redactor: d.redactor,
    chain: new MockChainParams(nowSec),
  });
  lifecycle.useCoordinator(coordinator);
  return { payer: d.backend.address, backend: d.backend, journal, policy, coordinator, lifecycle };
}

export type HostedMockRuntime = ReturnType<typeof createHostedMockPaymentRuntime>;
