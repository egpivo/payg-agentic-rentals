# Task 001 — Audit Log

Date: 2026-12-16. Type: research and architecture only. No code was implemented, no contracts were deployed, no transactions were sent, and no keys were used.

## Inspected
- Articles (via web fetch): the index at https://egpivo.dev/articles/ and the four resolved articles (see `docs/research/original-payg-architecture.md`). Three requested slugs returned 404; `payg-subscriptions` has no counterpart.
- The original repo `egpivo/payg-service-contracts` @ `089cdd2`, cloned **read-only into a temporary scratch directory outside this repo**: core, all rental modules, PoolRegistry, SplitLib, AccessLib, the test inventory, foundry.toml and CI.
- `algorandfoundation/x402-demo` (shallow clone): tutorial server/client, hono server, basic facilitator.
- npm tarballs (`npm pack`, unpacked only, never installed or executed): `@x402/core`, `@x402/fetch`, `@x402/avm`, `@x402/hono` @ 2.34.0. I read `@x402/avm` constants, `exact/client`, `exact/facilitator`, `@x402/core` `server` payment flows, and the `@x402/hono` middleware.
- Docs: dev.algorand.co x402 tutorial, the algorand.co developers page, the x402-foundation `scheme_exact_algo.md` spec, and facilitator.goplausible.xyz `/supported`.

## Commands executed (summary)
```
gh repo view egpivo/payg-service-contracts --json ...
gh repo clone egpivo/payg-service-contracts <scratch>/payg
git clone --depth 1 https://github.com/algorandfoundation/x402-demo <scratch>/demo
npm view @x402/{core,fetch,avm,express,hono} version; npm view x402-avm version
npm pack @x402/{core,fetch,avm,hono}@2.34.0 && tar xzf ...
find / wc -l / grep / sed over the cloned sources (read-only)
```
Nothing was installed into this repo. No changes were made to the original repo, ProofMeter or LongTail.

## Key findings
1. The original atomicity relies on EVM single-transaction `payable` calls. It does not carry over to x402.
2. The x402 default (`authorization`) flow runs the handler **before** settlement (`@x402/hono` dist). Granting a rental in the handler can grant without payment.
3. The `upfront` flow exists in `@x402/core@2.34.0` (`PAYMENT_FLOWS`).
4. The reference AVM facilitator has no replay cache. Replay protection relies on Algorand duplicate-txid rejection, so the server must deduplicate.
5. The facilitator accepts arbitrary client-signed transactions in the group (only `paymentIndex` must be an `axfer`) and simulates the whole group. An atomic app-call group is plausible but untested.
6. Original-code issues: the exclusive pay-per-use renewal overwrites `exclusiveUntil`; `RentalBundle` doesn't lock member rentals; there are no reentrancy tests and no tests for RentalBundle or the Digital* modules.

## Limitations
- The facilitator `/docs` page did not render, so the hosted facilitator's verify/settle schemas and policies are unverified.
- The per-route `upfront` configuration API was found in source but not exercised.
- The AVM box MBR figures were not re-verified against current docs.
- Articles were read through a fetch agent. Its quotes were cross-checked against the repo source where possible.
- The remaining hackathon time is unknown.

---

# Task 002 — Agentic Plugin Convergence Audit (2026-12-16)

Read-only. No code, no installs, no transactions, no commit/push.

## Inspected (commits)
- `egpivo/proofmeter` @ `9f4c460996b9662d55b24bb9413d721b7f1d5ace`: `README.md`, `packages/mcp-server/src/{capability,journal,signature-fuse,signer,signing-boundary,finality,tools}.ts`, `apps/cloud-backend/src/remote-mcp/auth.ts`, `apps/cloud-backend/src/approval-flag.ts`, `plugins/codex/plugin.json`, `.agents/plugins/marketplace.json`, plugin tree.
- `egpivo/longtail-exit-radar` (private) @ `dc8f5e5210185b800aba43879023ac115eacae582e4971ec6f055d5d3b76485d`: `README.md`, `src/mcp/{auth0,capability,provider,remote,journal,limits}.ts`, `src/harness/{approval,evidence}.ts`, `src/cordis/*`, `capabilities/manifests/harness.request_approval.json`, `wrangler.jsonc`, plugin tree.
- `egpivo/payg-agentic-rentals` @ `b30d4ff` (the Task 001 docs).
- Web: dapp.ing event page (read). DoraHacks returned HTTP 405 to automated fetches; its content comes from owner-pasted text and a GPT reading of the Build page, marked [O].

## Commands
`gh repo clone … --depth 1` into scratch; `git rev-parse HEAD`; `grep`/`sed`/`wc` over the sources. Nothing was executed from the cloned repos.

## Key findings
1. ProofMeter is EVM (Aevum, PolicyVault). Its spending authorization is not portable to x402 AVM; its journal, fuse, capability tiers and plugin patterns are.
2. LongTail has no payment code. Reusable: the Auth0 verifier, capability→tool map, `TOOL_ANNOTATIONS`, idempotencyKey/`duplicateOf`, `ApprovalManager`, `EvidenceRef`. The repo is private, so code must be copied in.
3. Both already use Auth0, so no new identity provider is needed.
4. MCP belongs on the agent side; the provider stays HTTP + x402 (ADR-A1).
5. Competitive landscape (owner-provided): GPU demo overlaps ComputeX, so the demo becomes resource-agnostic equipment with the full lifecycle (ADR-A8).

## Docs added
`docs/research/{hackathon-requirements,agentic-integration-proofmeter,agentic-integration-longtail}.md`, `docs/architecture/{plugin-convergence,unified-rental-mcp,agent-payment-flow}.md`, `docs/acceptance/agentic-e2e-acceptance.md`, `docs/decisions/agentic-integration-decisions.md`, `README.md`. The Task 001 docs are unchanged.

## Limitations
- Competitor builds were not inspected (descriptions only, via owner/GPT).
- ProofMeter `agent.ts` (1826 lines) was skimmed only via its tool list.
- The LongTail approval UI flow was not traced end-to-end.

---

# Task 003 — Product Architecture, Narrative & Demo Design (2026-12-16)

Docs only. No new external inspection: built on the Task 001/002 evidence (PAYG @089cdd2, ProofMeter @9f4c460, LongTail @dc8f5e52, @x402/* 2.34.0). No code, installs, transactions or keys.

Added: `docs/product/{product-overview,product-narrative,competition-positioning}.md`, `docs/architecture/{system-architecture,agent-provider-interaction,rental-domain-model}.md`, `docs/demo/demo-storyboard.md`, `docs/decisions/product-architecture-decisions.md`; README rewritten. Task 001/002 docs unchanged; superseded decisions are marked in the consolidated ADR table.

Final-review checklist: (1) narrative states four articles and no atomicity or on-chain-rental claims; (2) trust boundary in system-architecture §3; (3) tools are consistent across the interaction doc, domain model and storyboard; (4) six payment steps are separated; (5) renewal uses computeExpiry and invariant I5; (6) release is immediate, no refund, disclosed; (7) the device introspects on every call; (8) evidence table separates on-chain from attested facts; (9) no RentalRegistry dependency; (10) resource-agnostic (system-architecture §7).

Open: the 8th tool `operate_device`; the x402 upfront/hook configuration (Phase 0 blocker); accounts and funding; facilitator; policy values.

---

# Task 003.1 — Final Architecture Corrections (2026-12-16)

The owner approved the Task 003 architecture and narrative, including `operate_device` as the 8th tool, MCP on the agent side, the provider as HTTP + x402, the test-equipment demo, no RentalRegistry, release with immediate revocation and no refund, and autonomous payments within limits. Docs only: no code, installs, transactions or keys. Task 001/002 records are unchanged.

Corrections:
1. **Secrets** (system-architecture §3; domain model RenterKey; interaction §1–2). There is a per-rental `renterKey` for the control plane: `get_rental` now requires it, and a rentalId alone is no longer accepted. The `accessToken` is for the device only. Neither value appears in LLM context or logs. Local storage is a `0600` secrets file kept separate from the journal. There is a recovery path after a restart, and tokens are deleted after release or expiry. `operate_device` accepts exactly `{rentalId, operation}`.
2. **x402 order** (system-architecture §4): verify → pre-settlement validation → settle → activation → reconciliation. It is marked NOT implementation-ready until the Phase 0 spike on `@x402/hono@2.34.0`. Manual facilitator settlement is documented as the fallback.
3. **Renewal idempotency** (interaction §2.2; domain model I8): one renewalId maps to at most one txid, enforced by `Renewal.paymentTxId` and `409 RENEWAL_PAYMENT_EXISTS`. An unknown outcome never leads to a new signature. Retries reconcile the original txid first.
4. **Evidence** (system-architecture §5; storyboard scene 13): payments are on-chain and rental state is provider-attested. The docs state explicitly that we claim no trustless rental verification.
5. **Narrative**: "few seconds / no reorgs / fee sponsorship" is replaced with what is verified: no-fork finality once confirmed and blocks of about 3 s (from the Task 001 assessment). Fee sponsorship and the measured confirmation time are marked *pending validation*. The demo funds agents with ALGO either way.

Decisions P1, P2 (order only), P7, P8, P11 and P15 are now Accepted. P20–P23 were added.

---

# Task 003.2 — Final Consistency Pass (2026-12-16)

These are doc corrections only; the architecture and narrative were not rewritten.
1. The diagram now shows "8 MCP tools".
2. Release idempotency is specified in the HTTP API, the MCP tool and the domain rules.
3. A lost accessToken can't be reissued in the MVP. This is stated as a known limitation, reported via `NO_ACCESS_TOKEN`.
4. The secrets file is stated to be `0600` permission-restricted but not encrypted.
5. A transaction may be re-signed only once `lastValid` has passed and the chain confirms it is absent. This applies to both activation and renewal.

ADR P24 was added. Architectural revisions are now closed; the next step is the Phase 0 spike.

---

# Phase 0 — x402 TestNet spike (2026-12-16 → 2026-12-17)

**Scope.** A scratch spike outside the repo, with pinned `@x402/*@2.34.0` and hono 4.13.x. TestNet only.

**Accounts.** Three accounts were generated locally, with keys kept in a `0600` file outside the repo and never printed. Owner-authorized transactions:
- three USDC opt-ins, each 0 USDC;
- two 0.01 USDC payments from agent A to the provider, 0.02 USDC in total.

No other transfers, no MainNet, no retries.

**Findings** (details in `docs/research/phase0-results.md`):
1. The middleware upfront flow does not call facilitator verify. Hook aborts can only return 402.
2. The manual and middleware paths both passed with real settlement:
   - T1 `C6E4NKYI…WQIQ`, round 70301768;
   - T2 `BUXIT55L…HS3A`, round 70301773.
3. Fee sponsorship is verified on-chain. Fee payer is `ZMFK2OI7…RA22AA`; the agent's `axfer` fee was 0.
4. Two individual latency measurements, end to end: 5.0 s and 6.3 s.

**Decisions.**
- P25: manual facilitator settlement is primary; middleware is reference only, and middleware-first is superseded.
- P26: GoPlausible fee sponsorship is verified.
- The owner's policy values and Agent B runtime are recorded.
- The Phase 1 implementation requirements are documented in phase0-results §6.

**Next.** Phase 1 implementation awaits owner approval.

---

# Task 004 — Phase 1 rental server (2026-12-17)

Branch `feat/phase1-rental-server` (base `a0ac050`).

**Docs pass.** Corrected the narrative, system architecture (provider = Hono + `@x402/core` helpers + `HTTPFacilitatorClient`), ADRs P2/P5/P9/P13/P23 and the storyboard's Agent B. Task 001/002 historical docs (`architecture-proposal`, `plugin-convergence`, `architecture-decisions`, `rental-payment-lifecycle`) still mention middleware-first; they are left unchanged as history and are superseded by the consolidated ADR (P25).

**Implementation.**
- `packages/rental-domain`.
- `apps/rental-server` (Hono 4.13.27, `@x402/core|avm@2.34.0`, `node:sqlite`).
- `apps/device-sim`.

Payment routes use manual facilitator settlement. The transaction-ID claim uses `BEGIN IMMEDIATE`, `UNIQUE(tx_id)` and partial unique indexes (one occupying rental per exclusive resource, one live payment per rental/renewal, one open renewal per rental). The reconciler never calls settle.

**Verification.**
- 72 tests, all passing: domain, payment, concurrency, interop with stock `@x402/fetch`, lifecycle, device.
- `typecheck`, `lint` (Biome), `build` and `git diff --check` all clean.
- `npm audit`: 0 vulnerabilities (`@hono/node-server` was moved to 2.1.13 to clear an advisory against 1.x).

**No network actions.** No TestNet/MainNet transactions and no real facilitator calls. `~/.payg-phase0/testnet.env` was not read.

**Phase 0 spike.** The spike directory was inspected read-only and not modified.

---

# Task 004.1 — adversarial review corrections (2026-12-17)

**Scope.** Corrections on PR #1 (`feat/phase1-rental-server`), still Draft. No deployment, no TestNet/MainNet transactions, no real facilitator calls; `~/.payg-phase0/testnet.env` was not read.

**Changes.**
- P1: algod and indexer network identity (genesis hash) verified before chain evidence is used; fails closed.
- P1: `settledAt` is the verified block timestamp. Facilitator success is stored separately and does not activate on its own; 202 while chain evidence is pending; the reconciler completes without a second settle; disagreements are logged as `evidence.discrepancy` and stay unresolved.
- P2: activation boundary `settledAt >= holdUntil` → refund due.
- P2: `PAYMENT-RESPONSE` persisted (schema v2 migration: `settle_response`, `facilitator_settled_at`; stored payment payloads blanked) and replayed on idempotent retries.
- P2: backfill checks the full identity, including txid.
- P2: renewal `TX_FAILED` covered by tests.
- P2: non-exclusive resources no longer block availability.
- `@payg/rental-domain` declared as a dependency of the server; CI workflow added.
- The in-process concurrency test was renamed; a multi-process test is a documented limitation.

**Docs.** The domain model activation guard now reads `settledAt < holdUntil`; system architecture §5 gained the chain evidence rules; README lists the limitations. Task 001/002 history docs are unchanged.

---

# Task 004.2 — final payment and renewal safety (2026-12-17)

**Scope.** The two remaining P1 blockers in PR #1, which stays Draft. No deployment, no TestNet/MainNet transactions, no real facilitator calls; `~/.payg-phase0/testnet.env` was not read. All tests use mocks.

**P1-A: consistent absence evidence.**
- The transaction lookup is now `GET /v2/transactions?txid=` (verified against `TransactionsResponse` in the pinned algokit-utils: `current-round`, `transactions`, wire query key `txid`).
- An empty result counts as absence only at that same response's `current-round`, with both rounds strictly above `lastValid`.
- Indexer health must report `is-migrating: false` and `db-available: true`.
- The identity check remains a separate request (documented limitation).

**P1-B: pending renewal vs lazy expiry.**
- An ACTIVE rental with a SETTLING/UNKNOWN renewal is not ended lazily: it stays occupied and its token is not revoked, but device access is denied after the old expiry.
- Once the renewal resolves, it is applied (block time before expiry) or the deferred expiry happens (refund due, or definitive failure).
- Release returns 409 `RENEWAL_IN_PROGRESS` while a renewal is unresolved.
- No new states, no migration.

**Verification.** The race and stale-backend regression tests were run against the pre-fix code and failed there (reproduced), then pass with the fix.

---

# Task 005.1 — reservation credential recovery (2026-12-17)

**Root cause.** `reserve()` generated the renterKey on the server and returned it only in the first 201. An idempotent retry could not return it (only its hash is stored), so a lost response left the client with no usable credential.

**Change.** The client now generates the renterKey (32 random bytes, base64url) and persists it with the idempotencyKey before sending `POST /rentals` with `X-Renter-Key`.
- The provider validates the format and stores only SHA-256, in the existing `renter_key_hash` column (no migration).
- The key is never returned or logged.
- A retry must present the same key; a different key or different arguments give 409 `CONFLICT`.
- A key already bound to another reservation also gives 409 `CONFLICT` (`renter_key_hash` is UNIQUE).

**Scope.** No MCP, no payment lifecycle change, no transactions, no facilitator calls, no deployment.

---

# Task 005.2 — local MCP client foundation (2026-12-18)

**Scope.** A new workspace, `apps/rental-mcp`, implementing a stdio MCP server (`@modelcontextprotocol/sdk` 1.32.3, `zod` 4.6.7) with `list_resources`, `get_resource`, `get_rental` and the opt-in `reserve_resource`. There is no signing, no payment, no facilitator, no on-chain call and no deployment; `testnet.env` was not read.

**Implementation.**
- Typed provider client: zod-validated responses, timeouts, no redirects, sanitized errors.
- Stable `agentRef` per secrets home.
- A fresh renterKey and idempotencyKey per reservation, persisted with the request before sending.
- Pending records are resent with the original request and credentials (next identical call, or startup recovery); a definitive refusal closes them, and `CONFLICT` is surfaced and never regenerated.
- Secrets store: dir 0700, file 0600, refuses looser permissions, atomic writes, in-process queue plus cross-process lock file.
- Read-only by default.
- HTTPS required for non-loopback providers.
- A stderr logger that redacts all known renterKeys.

**Tests.**
- Stdio initialization and discovery against a real provider over loopback.
- Lost response, then restart and recovery, using a proxy that drops the response after commit.
- Concurrent store access from 4 OS processes.
- Persistence failure blocks the request.
- Redirect refusal, timeout and sanitization.
- No credential leakage.

---

# Task 005.2.1 — MCP reservation recovery and trust-boundary hardening (2026-12-18)

**Scope.** Reservation recovery and local persistence on PR #3 only. No signing, payment, deployment or chain calls.

**Changes.**
- **Provider binding.** The store (version 2) and each record are bound to the normalized provider URL. A mismatch, or an unbound version 1 store, is refused before any authenticated request or recovery; the MCP exits with code 3. There is no migration.
- **End-to-end idempotency.**
  - `reserve_resource` takes a caller-supplied `requestId`; the same requestId with the same arguments resolves to the same reservation (a stored result is replayed), and different arguments give `CONFLICT`.
  - The `delivered` flag is removed.
- **Locking.** The lock file records `{pid, host, token}`; only its owner removes it. There is no time-based takeover: a lock whose owner is gone fails closed with `SECRETS_LOCK_STALE`, with manual recovery documented in the README.
- **Outcomes.**
  - Only provider-shaped JSON refusals with known codes are definitive; any other 4xx stays pending.
  - Transitions are monotonic: `reserved` is terminal, and a later success beats an earlier refusal.
- **Other corrections.**
  - The file owner is checked as well as the directory owner.
  - Every load registers the stored keys with the redactor.
  - A failed directory fsync is an error, unless the filesystem does not support it.

**Tests.** The seven required regression scenarios are covered: provider A credentials never reach B (in-process and stdio), a lost MCP response after completion followed by a restart on a non-exclusive resource, `CONFLICT` on changed arguments, stale and concurrent lock contention across processes, a delayed timeout or refusal after confirmation, unexpected 4xx answers after a lost response, and redaction of keys written by another process.

---

# Task 005.2.2 — directory fsync durability (2026-12-18)

**Finding.** The set of fsync errors treated as "unsupported" included `ENOTSUP`, `EISDIR`, `EPERM` and `EBADF`, which can be real failures.

**Change** (`apps/rental-mcp/src/secrets-store.ts` only).
- `DIR_FSYNC_UNSUPPORTED = {EINVAL}`. On both Linux and macOS, fsync(2) documents `EINVAL` as "the file type does not support synchronization".
- `EISDIR` cannot come from a read-only directory open. `ENOTSUP` is documented only for macOS `F_FULLFSYNC`, which Node does not use. `EPERM`, `EBADF`, `EIO` and other errors are real failures.
- Every other error, including failure to open the directory, is `SECRETS_IO`.
- Supported platforms are Linux and macOS; other platforms are refused, because POSIX permission checks are required.
- The atomic write, rename and permission checks are unchanged.

**Verification.** A real directory fsync succeeds on Darwin 27.2 (local) and on the Linux CI runner (test "real directory fsync succeeds on this platform"). Injected `EINVAL` is tolerated; 11 other codes, and an error with no code, fail closed.

---

# Task 005.3 — payment authorization and signing foundation (2026-12-18)

**Baseline.** `main` at `5f39d4f` (PR #3 merged). Branch `feat/payment-authorization`.

**Scope.** Agent-side payment core with mocks only: intent, policy, authority, guarded signer, journal, submitter interface and coordinator. There is no production signer, no MCP payment tool, no network, no facilitator and no deployment; `testnet.env` was not read and no key was accessed.

**Commits.**
- Refactor: `ProtectedJsonFile` extracted from `SecretsStore`, behavior-preserving; all existing tests pass unchanged.
- Payment foundation and tests.
- Documentation: `payment-authorization.md` and ADR P27 (Proposed).

**Tests.** Added:
- intent binding and mismatches;
- every policy denial, including big-integer limits, inclusive limits and concurrent authorization;
- signer refusals (no or forged authorization, altered intent, expired intent, changed policy, no backend, backend failure);
- duplicate paymentId, persistence failure before submission, lost response, timeout, late results and duplicate recovery;
- altered journal, and re-authorization after a restart;
- provider binding and leakage;
- three real child-process restart scenarios: SIGKILL mid-submission followed by two concurrent recoveries, a lost response then lookup, and a timeout then resubmission of the same bytes.

## Task 005.3.1: cross-process signing and authorization hardening (2026-12-18)

**Cross-process signing.**
- A durable `signingClaim` is taken atomically with the authorization, and only the claim owner signs.
- Other processes get `SIGNING_IN_PROGRESS`; orphaned claims fail closed (`SIGNING_CLAIM_UNRESOLVED`) until the owner calls `resolveSigningClaim`.
- Claims are released only by persisting the signed bytes, by a guard refusal before the backend call, by rejection, or by the owner.

**Policy.**
- Snapshots are frozen and hashed.
- The authorization lasts 60 s.
- A policy change seen by the signer voids the authorization and releases the claim; the retry re-authorizes and re-evaluates spend limits.
- Linearization points are documented in `payment-authorization.md` §6b.

**Expiry.** Existing payments are matched by paymentId and intent hash before expiry is checked. Signed, submitted and unknown payments recover with their original bytes. Unsigned expired intents are rejected; new expired intents are not recorded.

**P24.** Documented that this implementation never re-signs and never creates a replacement paymentId; replacement needs an owner decision.

**Tests.** 10 new tests:
- 2 real OS-process tests: a race to sign controlled by a stdin barrier, and SIGKILL during signing followed by fail-closed behavior and owner resolution;
- policy changed after loading, and between authorization and signer verification (deferred barrier and load hooks);
- frozen snapshots and the authorization TTL;
- recovery after expiry (unknown, and signed but unsent);
- expired unsigned intents rejected;
- altered intents after expiry;
- a persistence failure leaving the claim in place.

The full suite passes 242/242 in 3 consecutive runs. There was no production signer, no keys, no network, no facilitator and no deployment.

## Task 005.3.2: ambiguous signing outcome hardening (2026-12-18)

**Problem.** A backend error after `SigningBackend.sign()` was invoked used to reject the payment and release the claim, even though a signature might exist.

**Fix.**
- Added the `DefinitiveSigningFailure` contract: only that error, meaning no signature was or will be produced, releases the claim and rejects the payment.
- Every other throw, timeout, lost response, malformed result or unexpected error is `SIGNER_OUTCOME_UNKNOWN`. The claim is kept as `outcome_unknown`, the call returns `SIGNING_OUTCOME_UNKNOWN` (not retryable), signing is never retried, and owner resolution is required.
- Unchanged: persisting before submission, the claim kept on persistence failure, the safe release on a policy change, recovery with the original bytes, and no replacement paymentId.

**Tests.** 8 new tests:
- definitive failure before signing;
- an ordinary error with no proof;
- a response lost after signing;
- four malformed results after signing;
- owner resolution required, with three invalid acknowledgements refused;
- no leakage;
- 2 real-process tests: SIGKILL after the backend completed, followed by two concurrent processes refused; and an ambiguous outcome in one process, after which a later process cannot sign.

There are no sleeps. Mocks only.

## Task 005.3.3: owner resolution race hardening (2026-12-18)

**Problem.** `resolveSigningClaim` only checked the in-process flight map, so another process could release a claim while its holder was still signing.

**Fix.**
- The resolution decision now runs inside one locked journal update.
- Same host: refused with `CLAIM_OWNER_ALIVE` while the holder PID is alive, or while this process's own flight is running.
- Cross host: never inferred; `remoteSignerConfirmedStopped` is required (`REMOTE_EVIDENCE_REQUIRED`).
- Mandatory input: `ownerConfirmsNoSignatureExists: true`, an evidence reference, and a disposition.
  - `abandon` → `SIGNING_ABANDONED`.
  - `reauthorize` → the claim and the authorization are cleared, and the next `pay()` needs a fresh authorization.
- Concurrent resolvers serialize; the losers get `NO_UNRESOLVED_CLAIM`.
- There is still no automatic takeover, and `pay()` / `recover()` cannot bypass a claim.
- The evidence required before confirming is documented in `payment-authorization.md` §6a.2.

**Tests.** 7 new tests, with no sleeps; the existing resolution tests were updated to the new input.
- 1 real-process test:
  1. A holds the claim behind a stdin barrier.
  2. B's resolutions are refused while A is alive.
  3. A is killed.
  4. A third process cannot sign; resolution without confirmation is refused.
  5. Two concurrent resolvers run: exactly one wins.
  6. Fresh authorization, then exactly one signature produced and one ledger transaction.
- 6 in-process tests: cross-host claims; an `outcome_unknown` claim with a live holder; the own process mid-flight; 9 incorrect confirmations; concurrent resolvers followed by concurrent `pay()` with no duplicate signing; `abandon` is never re-signed.

## Task 005.3.4: signing claim resolution safety review (2026-12-18)

**Problem.** `reauthorize` accepted the owner's attestation alone, even when an earlier signature might still be valid.

**Fix.**
- New `SignerAudit` and `ChainEvidence` interfaces (`evidence.ts`, fail closed: a missing source, a throw or garbage all mean `unknown`).
- `reauthorize` now requires an unexpired intent and signer verdict `no_signature`; chain absence is never accepted for it.
- New `void_expired` disposition: requires `now > intent.expiresAt + VOID_GRACE_SEC` and chain `absent_final`. The chain is never asked inside the window. It rejects with `VOID_EXPIRED_ABSENT` and `replacementPermitted`; a replacement needs a new paymentId from the owner.
- `abandon` is unchanged as the conservative path; its owner statement is now `ownerAcknowledgesSignatureMayExist`.
- Signed, submitted and unknown payments remain unresolvable and are recovered with their original bytes.
- The append-only `claimResolutions` log records the claim, the verdicts, the evidence reference and the resolver.
- No rental lifecycle code was touched.

**Tests.** 10 new in-process tests:
- signature produced, response lost;
- not yet submitted;
- submitted but unconfirmed;
- inside the validity window (the chain is not consulted);
- absent after definitive expiry, plus unknown and present chain answers;
- signer confirms `no_signature`;
- no or broken signer audit;
- concurrent reauthorization with a barrier, followed by concurrent `pay()`;
- reauthorization followed by recovery;
- abandoned payments are never re-signed.

The real-process resolution test now also checks the recorded `signerVerdict`. There are no sleeps. Mocks only.

## Task 005.4: Algorand transaction construction and guarded validation (2026-12-19)

**Inspected.**
- Payment docs, ADR P27 and `src/payments/`.
- Phase 0 results (read-only spike): the axfer had fee 0, and the GoPlausible fee payer paid 2000 µALGO in an atomic group.
- `@x402/avm` 2.34.0 client and facilitator (group construction, payload encoding, facilitator checks).
- The SDK pinned transitively: `@algorandfoundation/algokit-utils` 10.0.0-alpha.46.

**Dependency.** algokit-utils 10.0.0-alpha.46 is now an exact dependency of `rental-mcp`. The lockfile gained one line for the workspace entry; no new packages.

**Added.** `src/payments/algorand.ts`:
- TestNet-only network registry.
- `buildPaymentGroup`: the x402 sponsored group, or a single axfer under an explicit fee ceiling (default 0). Integer-only; `lastValid` bounded from a chain anchor; lease = H(intent); fixed note.
- `validatePaymentGroup`: decodes the bytes; requires a byte-identical canonical re-encoding (closes SDK field smuggling); checks every field, the fees, the validity window against the expiry, the group id and the txId.
- `checkSignedPayment`: the inner bytes must be identical, with a plain signature and the authorized txId.

**Integrated.**
- Intent and quote: optional `feePayer`.
- Authorization: `txnHash`.
- Journal: `transaction` plan written at the linearization point; `signature.paymentGroupB64` and `paymentIndex`; `claimResolutions[].txId`.
- `GuardedSigner`: plan hash plus byte re-validation before the backend; output verification. The backend interface now receives the exact unsigned bytes.
- `ChainEvidence` queries carry the txId and `lastValid`.
- `ChainParamsSource` interface, with a mock.
- The mock signer wraps the real bytes in a msgpack SignedTransaction with an HMAC "signature" (not Ed25519; no key).

**Tests.** `test/algorand-txn.test.ts`, 40 tests:
- valid group decoded with the SDK;
- no-fee-payer mode;
- u64 boundaries and 2^53+1 precision;
- validity window and boundary, lifetime cap, short window, future anchor;
- expired intent;
- 19 forged-field cases (genesis, sender, receiver, ASA, amount ±1, type, fees, rekey, close-to, clawback, lease, note, fee payer);
- intent binding;
- group integrity, txId and metadata lies, malformed bytes, field smuggling;
- every single-bit flip in both transactions (more than 900);
- altered bytes after authorization (`TXN_ALTERED`, backend never called);
- signer re-validation;
- signed-output checks;
- journal binding;
- backend tampering or a wrong txId (ambiguous, claim kept);
- unbuildable plan (no state change);
- recovery with the original bytes after the anchor moved;
- a plan rebuilt on re-authorization.

All earlier payment tests now run on real transactions.

**Constraints kept.** No production signer, no keys, no `testnet.env`, no real signatures, no facilitator, no network, no deployment. Rental lifecycle code untouched.

## Task 005.4.1 — Payment safety closeout (2026-12-19)

Scope limited to four blockers on PR #4 (owner master plan, Track A).

**A1 — rounds vs wall clock.**
- Finding: `void_expired` relied on `now > intent.expiresAt + 120 s` plus a source-labelled `absent_final`. With `MAX_ROUND_SEC = 5` this is an estimate, not proof.
- Change:
  - `ChainEvidence.observe` returns `{status, observedRound}` for the journaled txId;
  - the coordinator classifies `absent_final` only if `observedRound > lastValid`;
  - new refusals `ROUND_WINDOW_OPEN` and `NO_TRANSACTION_BOUND`;
  - `claimResolutions[].chainObservedRound` is recorded.
- The wall-clock check remains a precondition only.

**A2 — signature verification.**
- Finding: `checkSignedPayment` accepted any 64-byte value.
- Change: Ed25519 verification over `"TX" ‖ msgpack(txn)` with the sender key (= `intent.payer`); msig, lsig and rekey are refused.
- The mock backend signs with an ephemeral test key: random per run, env-inherited by child workers, never persisted. `PAYER` in the fixtures is derived from it.

**A3 — exposure.**
- Finding: `rejected` (including `SIGNING_ABANDONED`) was excluded from cumulative limits.
- Change: `holdsExposure()` keeps abandoned claims and signed-then-rejected records counted; only evidence releases exposure (definitive failure, `reauthorize`, `void_expired`).

**A4 — test stability.**
- The 31-failure run was not reproduced.
- Found: a disk at 100% and 10,160 leaked test temp dirs (1.5 GB) causing `ENOSPC` in an unrelated suite. Both test helpers now remove their temp dirs on exit.
- The original cause is still **unresolved** (disk exhaustion is a hypothesis).

**Tests.**
- 7 new tests: A1 ×3 (round window, unusable rounds, classifier), A2 ×1 (six forged or mis-keyed signatures), A3 ×3 (abandoned exposure, release by `void_expired`, classification table).
- The restart, leak and signed-check tests now use real signatures.
- Full suite: 314/314, three consecutive local runs (`--test-concurrency=1`, as in CI) with logs; typecheck, lint, build, audit and `git diff --check` clean.

**Constraints kept.** No production signer, no wallet secrets, no `testnet.env`, no facilitator, no network, no transactions, no deployment. Rental lifecycle code untouched; Task 006 documents not committed here.

## Gate A1 closeout checks (2026-12-19)
- **A1.1 (gap found and fixed).** A chain observation only carried the synced round, and nothing proved that the source had searched the transaction's validity window.
  - `ChainObservation` now carries `searchedFromRound`/`searchedToRound`.
  - `absent_final` requires the search to cover `[firstValid, lastValid]` and the sync to reach its end; a generic 404, a partial range, a lagging source or malformed bounds give `unknown` (claim and exposure kept).
  - The requirements for the 005.5 live adapter are documented.
- **A1.2 (gap found and fixed).** The daily limit counted only authorizations decided on the current UTC day, so an unresolved payment from 23:59 vanished at midnight (and from the session limit in a new session). The daily check now adds all outstanding exposure (`isOutstanding`) regardless of day or session; confirmed spending stays day-bound.
- Tests: one A1.1 coverage test (5 insufficient observations + 1 sufficient); two A1.2 tests (unknown and abandoned across midnight in a new session are refused; confirmed spending from yesterday is not counted; classification).
## Task 006 / 006.1 — Composable Rental Protocol: MVP architecture (2026-12-19)

**Task 006.**
- Read: the four PAYG articles; `payg-service-contracts@089cdd2`; metering-chain; this repo.
- Wrote the first MVP specification and decisions. They were left untracked in the PR #4 checkout, and are moved here unchanged as the basis for this revision.

**Task 006.1 (owner master plan).**
- Revised the spec to rev 2:
  - generic Composite Provider;
  - settlement strategy boundary (back-to-back MVP; Pool split and settlement windows future);
  - recursive composition with bounded limits and a mandatory depth-two mock test;
  - shared financial authority with a refund-solvency preflight;
  - observation-based routing;
  - truthful refund states;
  - the lineage table (inherited / new / future).
- Replaced invariants C1–C11 with B/N/M/R/F/K/O/P/E.
- Decisions M1–M22, including a conflict table against P9, P14, P18, P20, P24 and P27.
- New: `docs/product/implementation-roadmap.md` (central tracker, separate implementation and verification statuses); `docs/architecture/composition-domain-spec.md` (Task 007.1 specification).

**Gate B1:** owner approval required. No code, no secrets, no network, no transactions.

## Task 005.5 — Encrypted-keystore TestNet signer, offline (Gate A2) (2026-12-19)
- Scope: offline only. No wallet secret was read, no account created or funded, no network call, no transaction. Tests use ephemeral keys generated in-test, a mock provider transport and a mock indexer client.
- Added `keystore.ts` (scrypt + AES-256-GCM, versioned JSON, AAD over the header, 0600, TestNet only), `unlock.ts` (operator unlock via TTY/fd, zeroizing `UnlockedKey`), `keystore-backend.ts` (`KeystoreSigningBackend` behind `GuardedSigner`), `provider-submitter.ts` (x402 adapter: persist-and-verify before delivery), `live-evidence.ts` (indexer evidence decision logic, Gate A1.1), `src/cli/keystore-create.ts` (prints only the address).
- Tests (`apps/rental-mcp/test/testnet-signer.test.ts`, 23): wrong passphrase, tampering (AEAD over ciphertext/tag/IV/salt/address/KDF), permissions, MainNet refusal, sender/payer/txId mismatch, signature verified, persist-before-submit, ambiguous submit keeps state and never re-signs, secret scans of logs/errors/CLI output, A1.1 cases (lagging indexer, partial range, 404, round ≤ lastValid).
- Full suite 340/340 locally; typecheck, lint, build, `npm audit` (0), `git diff --check` clean.
- Docs: payment-authorization.md §6f, P27 appended, roadmap row 005.5, `docs/operations/testnet-live-procedure.md` (NOT EXECUTED; Gate E1).
- **Gate A2:** owner review required. Live execution requires explicit owner approval at Gate E1.

## Gate A2 closeout — Task 005.5 (2026-12-19)
- Owner reviewed PR #8: encrypted keystore approved for the MVP; documented JS memory limitations accepted; no HSM/daemon.
- Checklist verified by tests (`testnet-signer.test.ts`, now 30): AEAD + scrypt params; unique salt/IV per keystore; safe creation (O_EXCL|O_NOFOLLOW, 0600) and permission checks; malformed parameters refused; explicit operator unlock only (no env/argv); no secrets in logs/CLI/MCP (no MCP tool exposes keystore, unlock or signing); TestNet only; payer identity and address checksum before authorization and signing; no automatic re-sign; signed bytes persisted before submission. Table in payment-authorization.md §6f.
- Fixed: scrypt floor raised 2^14 → 2^15 (tests use 2^15). New `checkIntentAddresses` in the Algorand payment adapter (checksum + canonical re-encoding) runs in `buildPaymentGroup` and `validatePaymentGroup` and in the keystore backend; it closes a gap where an address with a valid checksum but non-zero padding bits was accepted by the intent check.
- Full suite 347/347 locally; typecheck, lint, build, `npm audit` (0), `git diff --check` clean. Initial CI 50434441572 success; closeout CI recorded in the PR.
- Verification status: **VERIFIED_OFFLINE** (not VERIFIED_TESTNET). Live use still needs Gate E1.
- Closeout CI: run 50437236619 on `76353fa`, success.

## Task 005.6 — MCP rental lifecycle tools (Gate A3) (2026-12-19)
- Added `apps/rental-mcp/src/lifecycle.ts` (`RentalLifecycle`): `activate_rental`, `operate_device`, `release_rental` MCP tools (registered only when a lifecycle with a payment coordinator is injected). Reuses the reservation credentials and secrets store, `PaymentCoordinator`, `GuardedSigner`, `X402ProviderSubmitter`; adds an HTTP `ProviderTransport` (`POST /rentals/{id}/activate` with PAYMENT-SIGNATURE, status lookup via `GET /rentals/{id}`).
- Deterministic paymentId per rental (`act-<sha256(rentalId)>`); a retry re-uses the journaled intent, so the coordinator never re-signs (unknown outcome → `PAYMENT_PENDING` with the original txId). The access token is persisted in the 0600 secrets store before the payment is reported settled, registered with the redactor, and never returned (tool output: `accessToken: "stored_locally"`).
- Fix: the TestNet genesis hash in the payment adapter (`NETWORKS`, `TESTNET_GENESIS_HASH_B64`) and docs was wrong (`…CDe1J4hfqaZv6I=`); corrected to `SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=` (the value used by `@x402/avm` and the provider). Found because the provider rejected the first end-to-end payment with INVALID_NETWORK; live TestNet payments would have failed the same way.
- Acceptance test `apps/rental-mcp/test/lifecycle.test.ts` (3 tests): discovery, reserve, pay+activate, operate, occupied resource refused for agent B with no signer/journal activity, release, B rents, duplicate activate/release without new payments, unknown outcome preserving txId/bytes across retries, released/expired rentals cannot operate, no secret in any tool response.
- Full suite 350/350 locally; typecheck, lint, build, `npm audit` (0), `git diff --check` clean. Mocks only: no wallet secret, no network beyond loopback, no transaction.
- **Gate A3:** owner review required. Not merged.

## A3-P1-1 remediation — PR #9 token recovery by rotation (Gate A3-R) (2026-12-20)
- Owner decision: Option A (provider-side recovery). The provider stores only `sha256(token)`, so the original token cannot be recovered. Implemented **rotation**: `POST /rentals/{id}/access-token/rotate` (renterKey auth; ACTIVE + confirmed activation payment + within period). One IMMEDIATE transaction swaps the stored hash in place, so exactly one valid token exists and concurrent rotations leave one. The token is never logged or traced.
- `authRental` now compares renterKey hashes in constant time (`timingSafeEqual`).
- MCP `activate_rental`: a confirmed payment without a stored token is never reported as usable (the `accessToken:"unavailable"` result is removed). The lifecycle rotates once (no payment, no signature) and stores the token; on failure it returns `TOKEN_RECOVERY_FAILED` (retryable).
- Review P2 fixed: provider `release` returns 409 `PAYMENT_IN_PROGRESS` (was `NOT_ACTIVE`) for SETTLING/UNKNOWN; MCP `release_rental` refuses with `PAYMENT_PENDING` while its activation payment is signed/submitted/unknown.
- Tests: `apps/rental-server/test/token-rotation.test.ts` (7) and 3 new cases in `apps/rental-mcp/test/lifecycle.test.ts` (lost activation response → recovery with signs=1/settles=1; lost rotation response → retry; release with a pending payment).
- Mocks only: no wallet secret, no network beyond loopback, no transaction. Not merged.

## Task 005.7 — live network adapters, offline verified (Gate A4) — 2026-12-19
- Branch `feat/live-adapters` from `4d46b6a`. New `apps/rental-mcp/src/payments/live/` (algod ChainParamsSource, HTTP ProviderTransport, HTTP indexer search client, facilitator adapter, USDC readiness + opt-in builder/validator, `createLiveAdapters`) and gated operator CLI `cli/usdc-optin.ts`.
- Offline only: tests use local node:http servers on 127.0.0.1 and injected fetch; no algod/indexer/facilitator contacted, no wallet file read, no opt-in, no payment, ephemeral keys only.
- Fixed TestNet genesis hash constant to `SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=` (identical to PR #9's replacement; test asserts equality with @x402/avm).
- Local: typecheck, lint, build, full suite 375/375, `npm audit` 0, `git diff --check` clean. Status VERIFIED_OFFLINE; live use requires Gate E1.

## PR #10 remediation — A4-P2-1 / A4-P2-2: opt-in through GuardedSigner (2026-12-20)
- Owner decision: all signing through the existing `GuardedSigner`; no separate signer.
- `asset_optin` intent purpose (amount 0, receiver = sender, no fee payer, fixed opt-in markers); explicit `SpendingPolicy.assetOptIn` branch (absent → OPTIN_NOT_ALLOWED); byte validator `validateOptInPlan` run at build and in `GuardedSigner`; payment and opt-in builders refuse each other's intents.
- `live/optin-run.ts` rewritten: coordinator + journal + `GuardedSigner` + `KeystoreSigningBackend` (via `lockingKeystoreBackend`) + `AlgodOptInSubmitter`; deterministic paymentId per attempt; re-run recovers, never re-signs. The direct `signMessage` path is removed (`grep -rn signMessage apps/rental-mcp/src` → only `unlock.ts` definition and `keystore-backend.ts`); a test asserts it.
- CLI requires `--journal-home`. Tests: new `optin-guarded.test.ts` (15), mock-algod end-to-end updated. Offline only: no network, no secrets read, no opt-in run, ephemeral test keys.

## Task 007.2 — Independent provider instances via configuration (Gate C2) (2026-12-19)
- Added `apps/rental-server/src/provider-config.ts` (zod schema, already used by rental-mcp; same pinned version added to rental-server): providerId, payTo, port, dbPath, `introspectSecretEnv` (name of the env var holding the secret; secrets never in the file), optional device port/URL, timing, catalogue (resources, prices, holdSec, operations, device model).
- `findInstanceConflicts` / `assertNoInstanceConflicts` and CLI `npm run check:providers -- <files>`: refuse shared providerId, DB path, payTo, any port (server or device), secret env name or secret value. Secret values are never printed.
- `createProviderInstance(cfg, deps)` wires one instance; `main.ts` and device-sim `main.ts` accept `PROVIDER_CONFIG=<file>`; without it the single-provider demo (`defaultCatalog`, `dev-scope-01`) is unchanged.
- Example configs `config/providers/{venue,av,livestream}.example.json`: placeholder payTo addresses are repeated-byte public keys (0xA1/0xB2/0xC3 ×32) with valid checksums — no one holds their keys; no keys or secrets in the repo. Provider names exist only in these files.
- Tests (`apps/rental-server/test/provider-instances.test.ts`, 9): three instances + three device-sims as real loopback HTTP servers with mock facilitator/chain/algod; same `room-01` on two providers; cross-provider rentals/holds/tokens/credentials rejected; separate DB files; 402 payTo per provider; checker unit + CLI process.
- Results: typecheck, lint, build OK; `npm test` 326/326; `npm audit` 0 vulnerabilities; `git diff --check` clean.
- No live network, facilitator, transactions or secrets. Launch of real multi-process servers is manual (documented); `main.ts` still contacts the configured facilitator/algod when actually run.

## Task 007.2 — owner review follow-up: multi-process launcher (2026-12-19)
- Owner approved the Gate C2 design; a shared TestNet network/USDC config is accepted for the MVP. Owner asked for a local multi-process launcher before merge.
- Added `apps/rental-server/src/launch-providers.ts` (`npm run providers:up -- <files>`):
  - runs the conflict check first and aborts on any conflict;
  - spawns each instance's rental-server and device-sim `main.ts` as separate OS processes via `PROVIDER_CONFIG`;
  - secrets reach the children only through inherited env vars named in the configs, never through argv or logs;
  - emits one `providers.ready` line with the child PIDs;
  - on SIGINT/SIGTERM, kills all children and waits for them to exit.
- `main.ts` now wires through `createProviderInstance`, which removes the duplicated wiring. The legacy env/`defaultCatalog` path is kept: it passes `resources` explicitly, and the defaults are unchanged (timing 15/45/60, chainConfirm 5×1000 ms, default reconciler grace).
- Added smoke test `apps/rental-server/test/providers-launcher.test.ts` (4 tests, about 2 s):
  - a local mock facilitator + algod + indexer server, reached through the existing URL env vars, so production code has no mock mode;
  - readiness is detected from forwarded child lines, with no fixed sleeps;
  - it covers concurrency, the shared `room-01`, cross-provider rejection, restarting one server process with its DB state kept while the others stay unaffected, a clean shutdown with no orphan PIDs, and no secrets in `ps` args or logs.
- Results: typecheck, lint, build OK; `npm test` 330/330; `npm audit` 0 vulnerabilities; `git diff --check` clean.

## Task 007.1 — Chain-independent composition domain (Gate C1) (2026-12-19)
- New `packages/rental-domain/src/composition.ts` (pure; no I/O, no new dependencies, BigInt money), re-exported from the package index. Existing primitive code paths unchanged.
- Implemented: `providerIdOf`, `componentKey`, `canonicalJson`, `canonicalManifest`, `manifestId`, `assertManifestBinding`, `validateManifest` (all §4.1 checks, all errors collected), `toCompositeResource`/`componentRefFor` (composite through the `Resource` abstraction), `compositeTimes`, `isTimeNested`, `openComposite`, `transition` (§6.4, total), `isBacked`, `isCompositeAccessValid`, `routeDecision`, obligation helpers, `refundLiability`, `projectState`/`toRentalView`.
- Tests: 58 new (10 spec groups + 7 extra verifications); full suite 375 passing (was 317). Seeded PRNG property tests; no property-testing dependency.
- Interpretation decisions recorded in `docs/architecture/composition-domain-spec.md` §8.
- Not implemented (out of scope): Pool split, deferred settlement, HTTP, persistence, payments.

## Task 007.1 — Gate C1 review follow-up (2026-12-19)
- Owner-approved interpretations recorded in composition spec §8.1 (component payment state; refund obligations persist until verified resolution; blocked refund → REFUND_DUE authorizes no new payment/signature; reconciliation preserves original txid; replacement needs cannot-settle evidence; address format only in domain, checksum in adapter).
- (a) Nested composite declarations verified against their own manifest (`nestedManifests`); `NESTED_UNVERIFIED` / `NESTED_DECLARATION_MISMATCH`; limits use verified values.
- (b) `NON_CANONICAL_PROVIDER`: provider ids must round-trip through `providerIdOf`.
- (c) `ComponentQuote.resaleAllowed` (default false) required; `RESALE_NOT_PERMITTED`.
- (d) Quote must cover `durationSec + skewSec`; `BACKING_OBSERVED` refuses with `DURATION_NOT_BACKED` and sets `exclusiveUntil = now + durationSec`.
- (e) Property test: no unresolved obligation disappears/regresses across random transitions from every state.
- Commit `6a3ead3`; tests 384/384 (was 375); CI 50437215479 (PR) and 50437211601 (push) success.

## Task 007.3 — Generic Composite Provider (Gate C3) (2026-12-19)
- Branch `feat/composite-provider` from `main` @ `bd6ded6` (includes merged PR #6 `478f035`, PR #7 `bd6ded6`, PR #8 `4d46b6a`). Roadmap rows 005.5, 007.1 and 007.2 are now MERGED. 007.3 is PR_OPEN (draft).
- New app `apps/composite-provider`:
  - `config`, `catalog` (discovery + manifest + `validateManifest` with nested manifests);
  - `client` (ordinary protocol);
  - `protocol` (`CompositeProtocol implements RentalProtocol`, wrapping a stock `RentalService`);
  - `orchestrator` (composition domain driven over HTTP);
  - `settlement` (MOCK component payer; manual/mock refunds behind interfaces);
  - `store` (own SQLite: durable customer ↔ component mapping, write-ahead intents, append-only events);
  - `instance`, `main` (refuses non-loopback facilitator/algod/indexer).
- Generic rental-server changes:
  - `RentalProtocol` interface;
  - `POST /rentals/:id/cancel` (unpaid HELD → EXPIRED `cancelled`, idempotent);
  - `ServiceHooks.onActivationClaim`, `peek`, `clampHold`, `cancelHeld`, `releaseInternal`;
  - provider config `resaleAllowed` (default false).
- Config only: `config/composites/event-production.example.json`, `config/composites/media-campaign.example.json` (depth two), `config/providers/ads.example.json`. The example providers set `resaleAllowed: true`. No example names in `src`.
- Tests:
  - `gate-c3.test.ts` (11): three primitive providers + device sims over real loopback HTTP, mock facilitator/chain/algod, one FakeClock, no sleeps.
  - `depth-two.test.ts` (2).
  - `rental-server/test/cancel.test.ts` (2).
- Not done: Task 008 financial authority; composite renewals; component-token re-issue; acquisition timeout.
- No live network, no secrets, no wallet creation or funding, no transactions. The mock payer key is generated in-process, never funded, and used only against mock facilitators.

## PR #11 remediation — C3-P2-1..4 (2026-12-20)
- Branch `feat/composite-provider` (PR #11, draft), on top of `e5cd487`. Normal push, no history rewrite, not merged.
- C3-P2-4 (component outcome semantics): `classifyOutcome` in `client.ts` (`success` / `definitive_rejection` / `unknown`). A typed 4xx is definitive only if no payment was signed; after signing, every non-success (202, 400, 401, 403, 404, 409, 5xx, lost response) is `unknown`: component stays UNRESOLVED, obligations kept, never re-signed, reconciled by re-observing the component rental and resending the SAME persisted payment. No new component payment is signed while another is unresolved. Unknown reserve outcomes keep the release obligation (idempotent reserve replay). Never ACTIVE without a confirmed payment and token for every component.
- C3-P2-2 (ACQUIRING deadline): `composition.acquisitionDeadlineSec` (default 120); absolute deadline persisted in `composite_rentals.acquire_deadline` on first entry to ACQUIRING and reused after restart. New domain state `RECOVERY_REQUIRED` and events `ACQUISITION_DEADLINE{unresolved}`, `RECOVERY_RESOLVED` (`packages/rental-domain/src/composition.ts`). Expiry records refund + release obligations, revokes access, never activates; `RECOVERY_REQUIRED → REFUND_DUE` only when every release obligation has evidence.
- C3-P2-1 (write-ahead refund): `refund_intents` table; `RefundSettlement.prepare/send` (optional); intent persisted before send; crash → same intent resent, never a new one (unless superseded with owner-approved evidence). Legacy `submit`-only settlements get a `submit_started` marker and are never resubmitted automatically after an interrupted call.
- C3-P2-3 (secrets at rest): AES-256-GCM (row/column-bound AAD) for component renterKeys, component tokens, the withheld customer token and the mock payer key; key from a 0600 key file (`secretsKeyFile`, default `<dbPath>.orchestration.key`), not an env var. DB created 0600; DB/-wal/-shm/key file with group/other bits → refuse to start. Legacy plaintext rows sealed in place on open.
- Tests: new `apps/composite-provider/test/remediation-c3.test.ts` (19); updated two `gate-c3.test.ts` cases whose old expectation (post-sign rejection = definitive failure) was the bug; domain tests for the new transitions.
- API changes relevant to PR #12: `CompositeState` gains `RECOVERY_REQUIRED`; `CompositeEvent` gains two events; `RefundSettlement` gains optional `prepare`/`send`; `CompositeStore` constructor takes optional `StoreOptions`; `OrchestratorDeps.acquisitionDeadlineSec` optional; test `MockRefunds` is now write-ahead (`prepared`, `sends`, `submitted` getter). HTTP routes and `RentalProtocol` unchanged.
- No live network, no secrets read, no keys, no real signatures, nothing merged.

## PR #11 remediation — I-1 / C3-F1 / C3-F2 (owner decisions 1 and 2) (2026-12-20)
- Merge order approved: #10 → #9 → #11 → #12. PR #11 now contains PR #9 (`origin/feat/mcp-lifecycle`) via a normal merge (no rebase, no force-push); it must merge after #9. Conflicts: `apps/rental-server/src/app.ts` (kept #11's async routes + #9's rotate route), roadmap and this log (both sides kept).
- I-1: `rotateAccessToken(rentalId, renterKey)` is now a REQUIRED member of `RentalProtocol` (no optional method / 501 fallback). `CompositeProtocol.rotateAccessToken` rotates the customer-facing composite token (401/404 auth, 409 unless the composite is ACTIVE with confirmed customer payment, atomic hash swap, serialized per rental, never pays/signs/logs). `ProtocolClient.rotateAccessToken` for components (primitive or nested composite).
- C3-F1: component observed ACTIVE with our persisted payment but no token → rotate, token sealed at rest, composite proceeds to ACTIVE without waiting for the deadline; rotation failure retried next reconcile; no new payment/signature.
- C3-F2: customer refund and component releases are independent durable obligations. Deadline → `REFUND_DUE` (no more RECOVERY_REQUIRED gate; legacy records moved by RECOVERY_RESOLVED without release gate). New `accounting_entries` table (`customer_refund_owed`, `customer_refund_settled`, `agency_loss`). Domain helpers `customerRefundStatus`, `componentReleaseStatus`; view fields `composite.refund.status`, `composite.releases[]` (additive).
- Tests: new `apps/composite-provider/test/remediation-i1-c3f.test.ts` (L1 primitive rotate via the composite client; L2 component recovery, customer rotation, 409 matrix, concurrency, nested composite preview; C3-F2 independence, evidence, crash/same txId, agency loss, restart, legacy record). Two superseded `remediation-c3.test.ts` cases removed (moved); domain deadline tests updated. L3 recursion tests: to be added on PR #12.
- Mocks and loopback only: no testnet.env, keys or keystores read; no Algod/Indexer/Facilitator; no real signature or transaction. Not merged.

## Task 007.4 — Rentals of Rentals, depth two (Gate C4) (2026-12-19)
- Branch `feat/rentals-of-rentals`, stacked on `feat/composite-provider` (PR #11, head `e5cd487`, CI 50439990394 / 50439952882). Draft PR; do not merge without owner authorization.
- New `apps/composite-provider/test/gate-c4.test.ts` (7 tests). Media Campaign → {Event Production → {Venue, AV, Livestream}, Ads}; both composites run the same Composite Provider code; the hierarchy comes only from config. Covers:
  - ordinary-protocol discovery and reservation;
  - recursive acquisition (exactly one rental per provider);
  - nested hold and access windows with skew;
  - two-level forwarding;
  - release to every primitive;
  - cycle (`CYCLE`) and depth (`DEPTH_EXCEEDED`) rejection, with no holds;
  - leaf loss while ACTIVE (REFUND_DUE at both levels, fail closed);
  - crash and restart at the outer and inner level (no duplicate payment);
  - refused leaf hold (no payment, all holds cancelled);
  - no-lost-obligation invariant.
- No changes to 007.3 production code were needed: depth two exposed no generic bug.
- Docs: `composite-provider.md` §Depth two (Gate C4 evidence table), `docs/operations/ror-demo.md` (mock-only runbook), roadmap rows 007.3 and 007.4.
- No live network, secrets, wallets, funding or transactions.

## PR #12 remediation — C4-P2-1, C4-P2-2 (2026-12-20)
- Branch `feat/rentals-of-rentals` (PR #12, draft). `origin/feat/composite-provider` (`9b0d3c7`, the PR #11 remediation) was merged forward with a normal merge: no rebase, no history rewrite, nothing merged into `main`. The audit-log and roadmap conflicts were resolved by keeping both entries.
- Behaviour taken over from #11: `RECOVERY_REQUIRED`, `ACQUISITION_DEADLINE`/`RECOVERY_RESOLVED`, unknown-after-signing (202), 0600 `<path>.key`, and write-ahead `MockRefunds`. In `gate-c4.test.ts` case 8b, the "≠ 200" expectation was tightened to "202 and ACQUIRING, component payment `unknown`, no refund decided". No assertion was weakened.
- C4-P2-1 (manifest binding):
  - `component_links.bound_ref_hash` and `bound_manifest_id` are persisted at reservation (`quoteHash(ComponentRef)` and the nested manifestId).
  - `revalidateComponent` (`catalog.ts`) re-discovers a component and compares it with the bound values. It runs before any component is reserved (on a change, nothing is reserved and the customer gets `409 MANIFEST_CHANGED`/`QUOTE_CHANGED`), before anything is signed for a composite component (a change is definitive and nothing is signed), and before access (`ACQUIRING→ACTIVE`, every forward, every `ACTIVE` reconcile). A change after payment leads to `DEGRADED→REFUND_DUE` with release obligations. An unverifiable binding fails closed with no state change.
  - The depth, component, leaf and `resaleAllowed` checks are kept: the bound manifest is re-validated.
  - The cycle and self-reference checks now compare `providerIdentityKey` (loopback aliases and the trailing hostname dot are normalised).
- C4-P2-2 (propagation, polling only):
  - `observeEx` requires a bound composite component's view to carry the bound `composite.manifestId` and a consistent `composite.state`. Otherwise the component is `UNOBSERVABLE`: access is denied and nothing degrades.
  - An inner `DEGRADED`/`REFUND_*`/`RECOVERY_REQUIRED`/... counts as lost backing, so the outer goes to `REFUND_DUE`.
  - Reconcile now re-observes `ACTIVE` composites, so a loss is reflected within one interval per level even without traffic.
  - The outer view shows `components[].innerComposite`.
  - Refund completion stays per level and needs its own evidence.
  - Latency and limitations are documented in `composite-provider.md` §State propagation and `ror-demo.md`.
- Tests:
  - New `apps/composite-provider/test/remediation-c4.test.ts` (9): binding persisted; change before reservation → rejected, no hold, no payment; restart with the same manifest → OK; change while HELD → the inner is never paid, refund owed, obligations kept; change while ACTIVE → 403, refund, release obligations; inner unreachable → 503, no false refund; leaf unknown → denied; inconsistent view → fail closed; inner REFUND_DUE → outer reflects it via reconcile, with no false refund completion.
  - New domain tests (3) for the identity normalisation.
  - A mutation check (binding check and inner-loss mapping disabled) makes the new tests fail.
- No live network, no secrets or keys read, no real signatures, no PR merged.
## PR #12 remediation — C4-F1 manifest/quote separation + L3 recursive token recovery (owner Decisions 1 and 3) (2026-12-20)
- Branch `feat/rentals-of-rentals` (PR #12, draft). `origin/feat/composite-provider` (`1b692fc`: PR #11 with I-1/C3-F1/C3-F2, containing PR #9) merged with a normal merge (no rebase, no force). Conflicts were in `orchestrator.ts` (header + constants), the roadmap and this log; both behaviours were kept. C4-P2-1/2 (bound_ref_hash, bound_manifest_id, revalidateComponent, inner-loss mapping) run on PR #11's state machine (deadline → `REFUND_DUE`; `RECOVERY_REQUIRED` legacy only).
- C4-F1, three separately versioned parts:
  - The **composition manifest** has `manifestId` (full content, unchanged) plus `manifestHash` over material fields only. Per component these are provider, resource, role, duration, hold, payTo, `resaleAllowed`, depth/path/leaves and the nested material hash (recursive).
  - The **component quote** covers amount, currency, durationSec, quoteId and expiry; expiry = min(published, fetch time + `composition.quoteTtlSec`, default 60). A composite publishes `manifestHash`, `quoteId` and `quoteExpiresAt`.
  - The **reservation commitment** binds manifestHash, the component quote hashes, the price and the customer authorization (`commitmentHash`). It is stored in the new `reservation_commitments` table and the `reservation.committed` event. The new `issued_quotes` table keeps every customer quote, and new link columns `bound_material_hash`, `bound_nested_manifest_hash` and `bound_quote` were added.
  - Rules before payment: every new reservation refreshes the quotes. A material change gives `409 MANIFEST_CHANGED` and is not adopted at runtime. A harmless update with the same total price is accepted. A total price change gives `409 QUOTE_CHANGED` with the new quote, and the customer re-authorizes. An expired or unknown quote gives `QUOTE_EXPIRED` / `QUOTE_CHANGED`. The optional cost-plus pricing is `markup`.
  - Rules after payment: re-validation covers material identity only. The committed component price is a ceiling: a higher 402 is never signed (`PRICE_ABOVE_COMMITMENT`, then refund and release). A lower 402 is paid, and the customer price is unchanged. The customer price must equal the commitment (preflight and claim).
  - `RentalService` gains `replaceResource` and `priorReservation` (additive).
- Existing tests: three cases in `remediation-c4.test.ts` changed the inner composite PRICE to simulate a manifest change. Under Decision 3 a price change is a quote change, so they now use a MATERIAL change (`resaleAllowed: false`). The "change before reservation" case now asserts that no customer rental exists at all; this check is stronger than before. No safety assertion was removed.
- New tests:
  - `remediation-c4f1.test.ts` (13): harmless update; fixed-price absorb; price change → refused, then re-authorized; expired/unknown quote; expired nested quote; three material changes; nested structure change vs nested price change; manifest change after payment; price above / below the commitment after payment; journal hashes.
  - `recovery-l3.test.ts` (1, L3): lost leaf reply under B and lost B reply under A, both recovered by rotation; customer rotation; wrong/missing renter at every level; one sign/settle per payment; no token logged.
  - Mutation checks (authorization price check disabled; price included in the material hash) make the C4-F1 tests fail.
- Mocks and loopback only: no testnet.env, keys or keystores read; no Algod/Indexer/Facilitator; no real signature or transaction. Nothing merged; Gate E1 not authorized.

## Task 009S — PR #12 replacement from clean main (2026-12-20)

- Order executed with owner authorization: #10 merge commit `54d526b` (main CI 50572239390 ✔), #9 merge commit `2d01b71` (50572566525 ✔), #11 squash `aecde92` (50572999671 ✔; tree identical to the #11 head `d329f2d`; the non-building `a1ffef8` is not in `main`).
- PR #12 (`feat/rentals-of-rentals`, `19ea61f`) still carries #11's unsquashed ancestry (`e5cd487`, `9b0d3c7`, `a1ffef8`, `1b692fc`). Its own changes are exactly `git diff 1b692fc 19ea61f` (20 files). That diff was applied onto `main` `aecde92` as branch `feat/rentals-of-rentals-v2`, with no force-push or rewrite of the shared branch. Only conflict: this audit log, rebuilt as main's log plus #12's entries (no duplicates).
- Check: every file under `apps/`, `packages/`, `config/` and the package manifests matches `19ea61f`, except `apps/rental-mcp/**`, which carries the #10 changes now on `main`. So the #11 changes are not duplicated.

## Task 010.1 — MCP runtime integration, Gate D1 (2026-12-20)
- Branch `feat/mcp-runtime` from `main` `1d05be5` (PR #13 merged, main CI green). Draft PR; owner review required before D2.
- MCP: `PAYG_PAYMENT_MODE` is required. Missing → `PAYMENT_MODE_REQUIRED`; invalid → `PAYMENT_MODE_INVALID` (exit 2); `live` → `LIVE_MODE_NOT_AUTHORIZED` (exit 4). In mock mode, non-loopback provider/device URLs are refused, `PAYG_PAYER_ADDRESS` is refused, and a process-wide guard (`fetch` + `net.Socket#connect`) refuses non-loopback destinations.
- `main.ts` wires `RentalLifecycle → PaymentCoordinator → GuardedSigner(EphemeralMockSigningBackend, FilePolicySource) → X402ProviderSubmitter`. Journal and policy live in `PAYG_MCP_HOME`. Startup recovery (`recoverPending` + `recoverAll`) runs before serving and never signs. New code is in `apps/rental-mcp/src/runtime/`. `npm run mcp:journal` inspects the journal.
- Provider: the live facilitator/algod/indexer defaults were removed from `rental-server/src/main.ts`. `FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL` are now required and must be loopback (`settlement-endpoints.ts`, also used by the composite entry point); `PROVIDER_LIVE_SETTLEMENT` is refused. `launch-providers.ts` passes the env through and has no default of its own.
- `npm run start:mock-facilitator`: loopback-only mock facilitator + algod + indexer with real payment verification, idempotent settle and JSONL evidence.
- Behaviour change outside the core: reservation idempotency (`reservations.ts` `sameRequest`) compares caller arguments only (resourceId, durationSec). The payer is per-process in mock mode; the stored request is still the one resent.
- Payment core: `git diff origin/main -- apps/rental-mcp/src/payments/` is empty.
- Tests: new `apps/rental-mcp/test/runtime-d1.test.ts` (real MCP binary + SDK client over stdio; real rental-server, device-sim and mock facilitator processes; startup refusals; network guard). `mcp-stdio.test.ts`, `agent.test.ts` and `testnet-signer.test.ts` were adapted to the required mode (the keystore-absence check now also covers `runtime/`).
- Mocks and loopback only: no testnet.env, keystore or private key read; no TestNet/MainNet; no real signing; nothing merged; Gate E1 not authorized.

## Task 010.1 — D1 review follow-up: reservation identity + drill prerequisites (2026-12-20)
- Owner review of PR #16 (`68ec0c4`), Decisions 1 and 2. No merge; D2 not started.
- Identity audit: the stable renter identity is the MCP home's secrets store, which holds a persistent non-secret `agentRef` per (home, provider) and a fresh 32-byte renterKey per reservation. requestId is looked up only inside that store. A stored record must now carry the store's agentRef and provider (new explicit check in `reserve`). The provider scopes idempotency by (agentRef, idempotencyKey) and requires the same renterKey hash for a replay. Activation builds the intent from the stored request's payer, and `assertBinding` refuses a different wallet before anything is signed.
- Finding (informational, no change): `X-Agent-Ref` is self-declared, not authenticated. Isolation rests on the random idempotencyKey plus the renterKey hash check, which the new test proves.
- Mock facilitator: drill-only `MOCK_FACILITATOR_HOLD_SETTLE=1` parks settles until `POST /_mock/release-settle`. Settlements now record `signedTxnSha256`. `mcp.started` is logged just before the transport connects.
- New `runtime-d1-identity.test.ts` (7 tests): same renter across processes → replay; altered params → CONFLICT; different renter → own rental, NO_CREDENTIAL on the other's; stolen idempotencyKey at the provider → 409 or a separate rental; concurrent different renters behind a barrier → isolated; 2A reserved, unsigned, restart → `INTENT_PAYER_MISMATCH`, nothing signed or paid, reservation HELD; 2B SIGKILL after signing → recovery confirms with byte-identical bytes, 1 signature, 1 settlement, same paymentId/txId.
- Payment core diff is still empty. Mocks and loopback only.

## Task 010.1 — D1 final review fixes (2026-12-20)
- Owner conditionally approved D1 at `9234aeb`. No merge; D2 not started.
- Fix 1, binding: rental-server, device-sim and composite now listen on `bindHost(env)`: 127.0.0.1 by default, other loopback addresses only via `BIND_HOST`, and a non-loopback value (`0.0.0.0`, `::`, LAN) is refused with `BIND_HOST_NOT_LOOPBACK`, exit 2. Ready lines report the actual `server.address()`. The device-sim default `RENTAL_SERVER_URL` changed from localhost to 127.0.0.1. The mock facilitator was already 127.0.0.1-only. The launcher has no bind setting of its own (children use the default). Outbound guards are unchanged.
- Fix 2, tampering: `SecretsStore` now refuses a store whose reservation records carry another agentRef (`SECRETS_CORRUPT`). Tampered records (agentRef, record providerUrl, store providerUrl) stop the MCP at startup with exit 3 (`PERSISTENCE_FAILED`/`SECRETS_CORRUPT`, or `PROVIDER_MISMATCH`) before any tool is served. The tests assert 0 signatures, 0 verify/settle calls, an empty journal, and the provider rental still HELD with the original payer and 0 payment_events.
- New tests: `runtime-d1-binding.test.ts` (3); 3 tamper cases in `runtime-d1-identity.test.ts`. Payment core diff is still empty.

## Task 010 Gate D1 closeout — PR #16 merged (2026-12-20)

- The owner approved D1 at head `ae36530` (CI 50627693668 / 50627685890). It was merged as `d36ead4`, and `main` CI 50635088144 passed.
- `git diff 1d05be5 d36ead4 -- apps/rental-mcp/src/payments/` is empty, so the payment core is unchanged.
- Owner notes carried into D2:
  - Loopback-only binding must not be loosened to support remote providers; a remote deployment needs its own network-boundary and authentication design.
  - A real-process test of the composite provider's non-loopback refusal is required in D2.
- Still not authorized: TestNet or MainNet access, real signing or payment, wallets, Gate E1, deployment.

## Task 010.2 — Gate D2 local recursive E2E (2026-12-20)
- Baseline before any change: `main` `95823c4` (includes PR #16 `d36ead4`), main CI 50636383774 green. A clean local baseline passed `npm ci`, typecheck, lint, build and the full suite (587/587).
- `npm run demo:up` (`apps/e2e/src/demo-up.ts`, `topology.ts`) starts the mock facilitator, the venue/av/livestream/ads primitives through the unchanged `providers:up`, Composite B `event-production` and Composite A `media-campaign`. Each is a separate process with its own DB, payTo and secret (env only), on 127.0.0.1 with free ports. Business data comes from the example configs listed in `config/demo/d2-topology.json`. SIGINT and SIGTERM stop every child and remove the run directory (tested).
- Every process loads `apps/e2e/src/loopback-guard.mjs` through `NODE_OPTIONS`, which blocks and records any non-loopback connect. All runs recorded zero attempts.
- Customer: the real MCP binary in mock mode, driven by the MCP SDK client over stdio, connected only to Composite A. Storyline: discover → reserve → activate (6 payments: customer→A, A→B, A→ads, B→venue/av/livestream; each with 1 authorization, 1 signature and 1 settlement, provider-confirmed, no duplicate txId) → 4 operations reaching the leaf devices → release cascade with per-obligation evidence (persisted before executed, provider ENDED + release record).
- Drills: (A) activation response lost after A answered 200 → rotation through `activate_rental`, old token 403, no second payment or signature; (B) MCP SIGKILL while the customer settle is parked, restart on the same home → byte-identical signed bytes, same paymentId and txId, 1 signature, 1 settlement, token recovery and operation work; (C) livestream rental-server SIGKILLed after holds → customer never ACTIVE, A `REFUND_DUE` with `customer_refund_owed`, the dead leaf's release outstanding, after restore every release closed with evidence, and REFUNDED never reported (manual refund settlement, no refund tx).
- Small API additions, each with tests (`apps/e2e/test/d2-api.test.ts`):
  - `RECONCILE_INTERVAL_MS`, optional and bounded, for rental-server and the composite; the defaults are unchanged.
  - The MCP `operate_device` operation may be a `role/…/operation` path. Segments keep the earlier charset, and the value goes only in the request body.
  - The mock facilitator has a drill-only `POST /_mock/hold-next-settle` endpoint.
  - The composite's config refusal is now a `config.refused` line with exit 2, and a real-process test covers the non-loopback `BIND_HOST` refusal (owner gap from D1).
- Evidence: `docs/demo/d2-run-{1,2,3}.json`, three consecutive clean runs, each in a fresh TMPDIR. No process or temp directory was left after any run. Each run checks its transcript against its own secret values, and `apps/e2e/test/d2-artifacts.test.ts` scans `docs/demo/`.
- Payment core: `git diff origin/main -- apps/rental-mcp/src/payments/` is empty. Mocks and loopback only. No TestNet or MainNet, real signing, wallet, keystore, deployment or merge.

## Task 010.2 — PR #19 owner review fixes (2026-12-21)
- The owner approved D2 function in principle at `c7441ad`; merge is not approved. These are fixes only, with no change in scope.
- P1, environment isolation: `launch-providers.ts` now builds each child's env from an allowlist of common non-secret settings plus that child's own secret variable; it used to inherit the whole environment. The demo topology already gave the composites, the facilitator and the customer MCPs explicit envs. New proof reads each process's real env from the OS (`/proc/<pid>/environ` or `ps eww`). The topology gate and a dedicated test now assert that no process holds a foreign secret. Positive control: each child's own secret is visible. Negative control: the launcher holds the 4 secrets it hands out.
- P2, listeners: `apps/e2e/src/os-inspect.ts` tries lsof, then ss, then `/proc/net/tcp{,6}` mapped to the pid's socket inodes. If none works it throws, and the gate and tests fail. `runtime-d1-binding.test.ts` no longer skips.
- operate_device: "." and ".." segments are now refused; before this fix they matched. New tests cover traversal, empty segments, illegal characters and overlong input on the real MCP binary. The single-segment format still works. Operations for an unknown role or an unauthorized op are refused, with no `access.forwarded` at A or B and no device operation.
- Drill A-direct: the customer MCP talks to A with no relay. The response is lost after the whole tree is ACTIVE (settle parked, MCP SIGKILLed, settle released). Rotation then replaces A's token hash, so the old token is invalid. There is 1 signature and 1 payment, and the device operates.
- Accepted limitations are documented in `ror-demo.md`: the mock refund stays REFUND_DUE, there are no per-event snapshots (Task 011), and agency loss is an estimate.
- `docs/demo/d2-run-{1,2,3}.json` were regenerated in 3 clean runs. Payment-core diff is 0.

## Task 010 Gate D2 closeout — PR #19 merged (2026-12-21)

- The owner approved D2 at head `d549804` (CI 50711315950 / 50711310279). It was merged as `465fb08` with a merge commit (no history rewrite), and `main` CI 50713521567 passed.
- Re-validation on a fresh clone of `main` `465fb08`:
  - `npm ci`, typecheck, lint, build: pass. Tests: 599/599. `npm audit`: 0 vulnerabilities. `git diff --check`: clean.
  - `npm run demo:e2e`: every gate passes, with no leftover processes or temporary directories.
- Payment core: `git diff 1d05be5 465fb08 -- apps/rental-mcp/src/payments/` is empty.
- The D2 transcripts `docs/demo/d2-run-{1,2,3}.json` were regenerated on `465fb08` (3 clean runs, secret scan passes). They are bound to that commit by SHA-256 in `docs/demo/d2-runs-provenance.md`.
- Still not authorized: TestNet or MainNet access, wallets, keystores or keys, the opt-in, real transactions, Gate E1, deployment.

## Task 011.0 — Phase 0 trust & correctness (2026-12-21)
- Owner approved Task 011 Phase 0 (PR #22 scope; Phase 1 only after Phase 0 passes). Decisions recorded: local dashboard first, no Auth0, Claude Code first, embedded UI in Phase 2, owner read-only API local/read-only/minimal, renewal after Phase 3.
- P1 fixed: mock settlement was shown as TestNet chain evidence (`evidenceSource:"chain"`, simulated `confirmedRound`, `lora.algokit.io` explorer link). `createProviderInstance` now requires an explicit `settlementMode` (only `"mock"`; `testnet`/`mainnet` refused with `LIVE_MODE_NOT_AUTHORIZED`). Mock confirmation records `evidence_source='mock'`, no round; views return `mode:"MOCK"`, `explorerUrl:null`, `confirmedRound:null` and a `mock` record. DB migration v3 rebuilds `payment_events` to widen the CHECK (rows, rowids, indexes kept; tested on a v2 DB).
- Mode marker on every MCP tool result (success and error, structured and text), provider and composite views, `mcp:journal`, D2 transcripts; MCP server instructions state payments are simulated. The MCP refuses to relay chain evidence in MOCK mode (`EVIDENCE_MODE_MISMATCH`).
- Policy refusals: `activate_rental` adds `details.policyViolations` (`POLICY_MISSING`, `OVER_*_LIMIT`, …) from the journal's recorded decision. `apps/rental-mcp/src/payments/` unchanged.
- `demo:up` writes a DEMO/MOCK customer policy and prints `PAYG_MCP_HOME`; tested end to end with exactly the printed values.
- `docs/demo/d2-run-{1,2,3}.json` regenerated on `7ed355e` (3 clean runs); hashes in `docs/demo/d2-runs-provenance.md`.
- Not done / not authorized: TestNet, MainNet, keys, keystores, Cloudflare, Auth0, Phase 1 (read tools, owner API, dashboard), merge.

## Task 011.0 — PR #22 final-review remediation (2026-12-21)
- Scope: settlement-label audit, SDK tool errors, composite refund evidence. Not merged; Phase 1 not started; `apps/rental-mcp/src/payments/` diff 0.
- Settlement classification findings (read from code):
  - `mcp:journal` `settlement` (`apps/rental-mcp/src/cli/settlement-label.ts:settlementLabel`). **Defect fixed:** at `99fa177` `journal-inspect.ts` printed `mock` for ANY mock-signed payment, including `signed`/`submitted`/`unknown` (pending) ones. Now: `mock` (l.29) only if `state=confirmed`, `outcome.code=CONFIRMED` and `outcome.evidence=provider:<rentalId>` (written by `coordinator.apply` only when the provider transport reported this exact txId settled; the provider confirms only after its mock-ledger lookup matched, `service.ts:confirmFromChain` l.564–567) and signer `mock-ephemeral`; `mock_pending` (l.28) for open outcomes; `none` (l.25–26) for unsigned or rejected; `unlabeled` (l.27, l.30) for other signers or a confirmed record without provider evidence.
  - Provider `evidenceSource` (`apps/rental-server/src/service.ts:evidenceOf` l.1124–1137): `mock` only on rows written by `confirm(...,"mock",null)` from `confirmFromChain` in mock mode (status confirmed, or refund_due after confirmation); `null` for settling/unknown/failed; `legacy_unlabeled` for rows labelled `chain`/`facilitator` before 011.0 (historical only: no fresh-mock producer of those labels exists; `confirm(...,"facilitator")` has no caller). Round and explorer URL are always `null` in mock mode; `reconciler.ts` l.100 stores no round (`recordableRound`).
  - Composite `refund.evidenceSource` (`apps/composite-provider/src/protocol.ts:refundView` l.342–349). **Defect fixed:** at `99fa177` a sent-but-unverified refund (REFUND_PENDING) was labelled `mock`. Now `mock` only when `customerRefundStatus` is `refunded`.
- SDK schema errors: implemented. `server.ts:wrapSdkToolErrors` (l.49) wraps the SDK's `createToolError`, so input-validation errors (`INVALID_ARGUMENTS`) and unknown-tool errors (`TOOL_ERROR`) carry `mode:"MOCK"`, stay `isError` CallToolResults and contain no payment or settlement status. Limitation: this relies on an SDK internal of the exactly pinned `@modelcontextprotocol/sdk` 1.32.3; startup fails closed if it is missing, and a test covers every tool.
- Tests added: `apps/rental-mcp/test/settlement-label.test.ts` (5); `apps/rental-server/test/mock-evidence-011.test.ts` covers pending/failed payments; `apps/rental-mcp/test/lifecycle.test.ts` covers invalid arguments for each tool plus an unknown tool; `apps/composite-provider/test/refund-evidence-011.test.ts` (4: refunded, submitted-unverified, send-unknown, owed).
- `docs/demo/d2-run-{1,2,3}.json` regenerated on `61c640a` (3 clean runs); provenance updated.
- Remaining limitations: SDK-internal hook (above). Labels `unlabeled`/`legacy_unlabeled` apply only to historical or non-mock records. The testnet/mainnet vocabulary is unit-tested but cannot be wired. JSON-RPC-level errors outside tools/call (e.g. malformed requests) are protocol errors and carry no mode.
- Verdict: **PASS WITH LIMITATIONS** (the limitations above).

## Task 011.0 — PR #22 conditional approval follow-up (2026-12-21)
- The owner conditionally approved PR #22 at `d345264`. The required change is to remove the dependency on the private SDK `createToolError`.
- Removed `wrapSdkToolErrors` (`apps/rental-mcp/src/server.ts`) together with its startup check. No SDK internals are used now. Application-generated results from `respond()` (success, ToolError, INTERNAL) still carry `mode:"MOCK"`. **This supersedes the claim in the previous entry**: errors the SDK generates (input validation, unknown or disabled tool, JSON-RPC errors) carry NO mode marker. This is a documented limitation (payment-authorization.md §6h.1). Tests now assert only the SDK's normal behaviour for those errors (`isError:true`, an SDK message) and that they contain no payment or settlement status. Payment behaviour and protocol semantics are unchanged.
- CI hang investigation. PR CI run 50740669776, attempt 1:
  - The job stalled in `npm test` right after `remediation-c3.test.ts` "group/world-accessible DB or key file" (06:10:16) and logged nothing more until it was cancelled at 06:27. The runner then killed one test-file `node` process and `esbuild`. Attempt 2 of the same commit passed, and this file took 0.26 s.
  - **Earlier occurrence before Task 011:** run 50635489461 (`docs/d1-closeout`, sha `9726d6c`, 2026-12-20) hung in the same file, `remediation-c3.test.ts` (C3-P2-4 "HTTP 404 after signing"). That run sat for 6 h until it was cancelled, with the same orphan pattern.
  - In the last 60 runs, these are the only two hangs.
  - Locally, 25 isolated runs of the file and 9 full suites did not reproduce it.
  - This PR does not change the code that file exercises: the diff on `composite-provider/src/store.ts`, `secrets.ts` and the test is 0.
  - **Finding:** (a) a pre-existing intermittent hang in `remediation-c3.test.ts`, not related to Task 011. The hang points differ (mid-file once, end of file once), which suggests a teardown or open-handle issue in the shared `World` harness (servers, mock algod), i.e. (b). The exact handle is not identified.
  - **Recommendation (not applied, out of scope):** set a per-test/file timeout in CI (`--test-timeout`) so a hang fails fast instead of running for hours, then instrument `World.close()` and `Endpoint.stop()` for open handles.
- Verdict: **PASS WITH LIMITATIONS**. Limitations: SDK-generated errors carry no mode marker; the intermittent `remediation-c3` CI hang is pre-existing and not root-caused.

## Task 011 Phase 0 closeout — PR #22 merged (2026-12-21)

- The owner approved PR #22 at head `92fc4c3` (CI 50746038223 / 50746042862). It was merged as `6e66279`, and `main` CI 50748730664 passed.
- Clean-clone validation on `6e66279`:
  - `npm ci`, typecheck, lint, build: pass. Tests: 621/621. `npm audit`: 0 vulnerabilities. `git diff --check`: clean.
  - `npm run demo:e2e`: every gate passes, with no leftover processes or temporary directories.
- Payment core: `git diff 1d05be5 6e66279 -- apps/rental-mcp/src/payments/` is empty, and GuardedSigner is unchanged.
- Verdict: PASS WITH LIMITATIONS.
  - Errors generated by the SDK itself carry no `mode`.
  - `unlabeled` / `legacy_unlabeled` remain possible for historical or non-mock records only, and never with a round or link.
  - TESTNET and MAINNET vocabulary is reserved until Gate E1.
  - The pre-existing intermittent hang in `remediation-c3.test.ts` is tracked in a separate CI-reliability PR.
- Not started: Phase 1. Not authorized: TestNet or MainNet, keys or keystores, live transactions, Gate E1, deployment.

## Task 011.0a — CI reliability, PR #24 merged (2026-12-21)

- The owner approved PR #24 at head `7b2b643` (PR CI 50754121515 / 50754177551). Before the merge, the PR text was corrected at the owner's request: the timeouts are three separate mechanisms, not one.
  1. `--test-timeout=120000` is a node:test test-execution limit (Node 22 docs). It is not documented as a process watchdog. On 22.23.2 with process isolation, a file kept alive outside any test was also cancelled at the limit (verified locally with a 3 s limit). We treat this as observed behaviour, not a guarantee.
  2. The in-process hook and suite timeouts in `remediation-c3.test.ts` (30 s / 60 s) and the 10 s `Endpoint` start/stop bound exist to fail early *with diagnostics*.
  3. GitHub Actions `timeout-minutes` (step 12, job 20) is the final guarantee against an indefinite CI hang.
- Merged as `4d09f4a`; `main` CI 50789950313 passed.
- Clean-clone validation on `4d09f4a`:
  - `npm ci`, typecheck, lint, build: pass. Tests: 621/621. `git diff --check`: clean. No leftover temporary directories.
  - `npm audit`: 0 vulnerabilities. The first call returned "audit endpoint returned an error"; the retry reported 0.
- Diff `6d35f3e..4d09f4a`: 4 files: `package.json`, `.github/workflows/ci.yml`, `apps/composite-provider/test/world.ts`, `apps/composite-provider/test/remediation-c3.test.ts`. No `src/` changes. Payment-core diff since `1d05be5`: empty.
- Limitation: the original CI hang was never reproduced. The fixed bind-error hang is a plausible cause, not a proven one.
- Not authorized: TestNet or MainNet, keys or keystores, live transactions, Gate E1, deployment.

## Task 011 Phase 1A — rental visibility and read-only MCP tools (2026-12-21)

- Owner decisions: Phase 1 plan approved. D1 is `GET /rentals/:id/composition`, D2 is the local read API with the real runtime, D3 is Claude Code first. PR #26 (plan only, a single docs file, CI green) was merged as `4eead76`. The first main CI attempt failed with EADDRINUSE in a composite-provider test (the port race, unrelated to the docs) and passed on rerun. The port fix is in separate Draft PR #27.
- Implementation: see `docs/architecture/rental-visibility.md` (read model, endpoint, disclosure matrix, tools, read-only invariants).
- Existing GET side effect, documented and unchanged: `RentalService.view` applies the time-driven `lazyTransition` (HELD→EXPIRED after holdUntil, ACTIVE→ENDED after exclusiveUntil). It is clock-driven, not caused by the query.
- One security test was adjusted, explicitly: the Gate A2 tool-name rule (`/sign|key|unlock|pay/`) exempts exactly `get_payment_evidence`, the owner-specified name, by exact name. The test also now asserts that the tool is registered read-only and that `read-tools.ts` reaches no coordinator, signer, activation, release, rotation or recovery call.
- Payment core (`apps/rental-mcp/src/payments/`) and GuardedSigner: diff 0.

## Task 011 Phase 1A closeout — PRs #27 and #28 merged (2026-12-21)

- The owner approved both PRs and kept the tool name `get_payment_evidence` with its single exact-name exemption.
- Merge order:
  1. PR #27 (port allocation; head `d3d69a1`) was merged as `a157389`; main CI 50809486511 passed.
  2. main was merged into #28, cleanly, at `897298b`; PR CI 50810216310 / 50810225737 passed.
  3. PR #28 was merged as `4b04929`; main CI 50811593867 passed.
- Validation on `897298b` (clean clone):
  - `npm ci`, typecheck, lint, build: pass.
  - Tests: 640/640, three times.
  - `demo:e2e`: three times, all 8 gates PASS each time.
  - `demo:visibility`: all 9 gates PASS (V1–V4, including the secret scan and zero payment side effects).
  - `npm audit`: 0 vulnerabilities. `git diff --check`: clean.
  - No leftover processes or temporary directories.
  - The first `demo:e2e` attempt in the script exited 2 only because older transcript files existed in its output directory; it was rerun with a fresh directory.
- Exemption check: `READ_ONLY_EXEMPT` is defined exactly once (`testnet-signer.test.ts`).
- Payment core and GuardedSigner diff: 0.
- Next: Phase 1B, the local dashboard. The design and plan are in Draft PR #29; implementation needs a separate review. Gate E1 is not authorized.

## Task 011 Phase 1B — local dashboard (2026-12-21)

- Owner approved the Phase 1B plan (Draft PR #29) and decisions:
  - B-D1: separate `npm run dashboard` process;
  - B-D2: 5 s polling with manual refresh;
  - B-D3: Playwright.
- Implementation and security rules: `docs/architecture/rental-visibility.md` §7. The server reuses `RentalReader`; the page derives no status.
- New dev dependency: `playwright` 1.66.1, pinned. Its Chromium is downloaded at setup: locally with `npx playwright install chromium`, and in CI with a new step `npx playwright install --with-deps chromium`. At runtime the test browser may contact only 127.0.0.1.
- Finding while testing: Node's `fetch` silently ignores a custom `Host` header, so the Host/Origin checks use raw `node:http` requests.
- Payment core and GuardedSigner: diff 0. Nothing new can pay, sign, activate, release or change the policy.

## 2026-12-22 — Task 011 Phase 1B review fixes (PR #31)

Owner review of PR #31: PASS WITH FIXES. Two findings fixed, nothing else changed.

- **GET only.** `apps/rental-mcp/src/dashboard/server.ts` now answers HEAD with 405 and `Allow: GET`, like every other non-GET method. Host/Origin checks, CSP and the absence of CORS headers are unchanged.
- **Malformed rentalId.** A `URIError` from `decodeURIComponent` is caught and returns 400 `BAD_REQUEST`. Before this fix the error escaped the request handler.
- **Tests (real HTTP, in `apps/e2e/src/dashboard-check.ts`, gate B3):** HEAD on `/` and on `/api/policy` → 405; raw paths `/api/rentals/%E0%A4%A/composition` and `/api/rentals/%ZZ%/payments` → 400 with code `BAD_REQUEST`; a valid `/api/policy` afterwards → 200, and the dashboard process has not exited.
- RentalReader, payment core and GuardedSigner untouched; no new dependencies; UI and polling unchanged.

## 2026-12-22 — Task 011 Phase 1B merged (PR #31)

Owner approved PR #31 at head `98dfd5c` with no further changes. Marked ready, merged with a merge commit as `2a19201`; main CI run 50942794657 passed. Roadmap row 011.1B set to MERGED. MOCK only; payment core and GuardedSigner unchanged; Gate E1 remains unauthorized. Next: Phase 1C (Claude Code plugin + Codex integration), to be planned and reviewed before implementation.

## 2026-12-22 — Task 011 Phase 1C: Claude Code + Codex integration (Draft PR)

Owner approved the Phase 1C plan (PR #33) and C-D1–C-D4. Implemented in one Draft PR; nothing merged.

- **One plugin for both clients.** Codex now has a plugin format, so `integrations/payg-rentals/` carries both manifests (`.claude-plugin/`, `.codex-plugin/`), one skill and one launcher. This replaces the plan's separate `integrations/claude-code/` and `integrations/codex/` folders and the generated `AGENTS.md`. Local marketplaces: `.claude-plugin/marketplace.json`, `.agents/plugins/marketplace.json`. Not published.
- **Launcher** `bin/payg.mjs` (no dependencies; runs from each client's plugin cache). It reads `~/.payg/profiles/<PAYG_PROFILE|demo>.json` and refuses (starts nothing) unless: the profile and its folder are owned by the user and private; mode is `mock`; URLs are loopback; repoRoot holds the MCP; the network-guard setting points into the repo; and `payg:up` is alive. It passes only PATH, HOME and the profile values to the MCP. When it refuses, a stand-in server offers one read-only tool, `get_setup_status`. This deviates from the plan, which had every tool return the error.
- **`npm run payg:up`** starts the topology and the dashboard, and writes the `demo` (reserve) and `readonly` profiles. Each profile has its own MCP home and renter identity. The profiles are removed on SIGINT/SIGTERM.
- **Agent-paced holds** (not in the plan; found while recording):
  - The demo topology's customer hold is 25 s. A real Codex turn takes 35 s, because each write tool goes through Codex's approval reviewer, so Codex lost the hold.
  - payg:up now starts the same topology from adjusted copies: provider holds 300 s, event package 260 s, media campaign 120 s. Holds must nest.
  - Prices, durations and policy are unchanged. The scripted gates and demos keep the 25 s topology.
- **Server instructions** (`apps/rental-mcp/src/server.ts`, outside the payment core): one added sentence. In MOCK mode, the server now tells the agent to say MOCK when it mentions money and to explain states in plain words. The first real session had quoted a price without saying MOCK.
- **Gates:** `apps/e2e/test/p1c-integration.test.ts`.
  - C1–C5: the launcher is started exactly as each client config says, with an empty HOME.
  - C6a: the real `claude` and `codex` CLIs install the plugin into an empty HOME, and PAYG runs from the installed copies. Skipped when the CLIs are absent, as in CI.
- **C6b recorded sessions** (`npm run demo:agent`, `PAYG_RECORD_REAL_AGENTS=1`, owner C-D1):
  - One Claude Code session and one Codex session, each 5 turns: catalog, rent and activate, explain and use, release, outage.
  - The conversation was sent to Anthropic and OpenAI. The PAYG data is MOCK. The recordings are scrubbed of paths and scanned for secrets.
  - Claude Code loaded the plugin with `--plugin-dir`. Codex had the plugin installed in the user's Codex config for the recording and removed afterwards.
  - Tools were pre-approved for the non-interactive run. Codex used its automatic reviewer (`approvals_reviewer="auto_review"`).
  - Earlier attempts failed and were discarded:
    - an unrelated broken Codex marketplace made a check fail; orphaned processes were stopped;
    - holds expired;
    - Codex refused write tools under `approval_policy=never`.
- **Payment core, GuardedSigner and policy:** diff 0. MOCK only; no TestNet/MainNet, keys, signing or deployment. Gate E1 not authorized.

## 2026-12-22 — Task 011 Phase 1C final review fixes (PR #34)

Owner review of PR #34 asked for four things: Codex factual accuracy, re-recording with the final skill, a check of the reservation holds, and a full regression.

- **Factual accuracy.**
  - The skill gains "Describing a composition accurately": read `kind`, never assume it; quote PAYG's counts; use the operation paths that `get_resource` lists.
  - The shared read model's `summarize()` (rental-domain) now returns `providers: {total, composite, primitive, unidentified}`. It is part of `get_composition`'s output schema (`server.ts`) and is shown on the dashboard as "6 providers · 2 composite · 4 independent". Agents quote it instead of counting.
  - A recording with only the skill fix still had Codex say "five provider IDs" while listing six. That is why the counts moved into PAYG.
  - New unit test `packages/rental-domain/test/read-model-summary.test.ts`. Gate C3 asserts that both clients and the dashboard return 6/2/4/0.
- **Recorder checks.** `demo:agent` checks every turn and exits non-zero on any problem:
  - dashboard consistency: the agent's last `get_composition` against the dashboard read right after the turn, per node: kind, acquisition, status, freshness, completeness;
  - provider counts in the answer, recounted from the nodes, and `summary.providers` against the nodes;
  - `operate_device` paths are authorized and succeed;
  - MOCK is named whenever money is mentioned.
  - Raw tool results are used only for the checks and are not saved.
- **Re-recorded** Claude Code and Codex, five turns each, with the final skill. All checks pass (`problems: []`). Read in full. Two wording slips remain:
  - Claude Code turn 4 says "release policy" for the refund policy;
  - Codex turn 5 attributes `DOWNSTREAM_UNAVAILABLE` to the provider (it is PAYG's reason).
  - The earlier recordings were replaced.
- **Holds.**
  - New test: `agentTopology()` copies differ from the originals only in `holdSec`. The topology is otherwise identical. The originals keep 25 s. The holds nest: 300 > 260 > 120.
  - `npm run demo:holds` evidence (`docs/demo/agent/p1c-holds-run.json`): reserve without paying.
    - Nesting is confirmed live.
    - All six levels are EXPIRED about 121 s later, with every release obligation done.
    - 0 signatures, settlements and provider payments.
    - The resource can be reserved again.
- Payment core and GuardedSigner diff 0. MOCK only. Gate E1 not authorized.

## 2026-12-23 — Task 011 Phase 1C merged (PR #34)

Owner approved PR #34 at `70f04e5`.

- Merged with a merge commit: `e47bb7074859f6b8fca3a6ae84461d8be5eabdb3`. main CI run 51206880145: success.
- Clean-clone validation at `e47bb70`: `npm ci`, typecheck, lint and build exit 0; full tests 646/646 three times; `demo:e2e` three times, `demo:visibility` (all V1–V4 gates) and `demo:dashboard` pass; `npm audit` 0 vulnerabilities; `git diff --check` clean; 0 leftover processes or temp dirs.
- Payment core diff 0 lines; GuardedSigner files touched 0.
- Roadmap 011.1C set to MERGED.
- `docs/demo/agent/README.md`: added reviewer notes for the two wording slips (refund policy called "release policy"; `DOWNSTREAM_UNAVAILABLE` attributed to the provider). The recorded agent text is unchanged. A re-run of `demo:agent` regenerates this file without the notes.
- MOCK only; no TestNet/MainNet, keys, signing or deployment. Gate E1 not authorized.

## 2026-12-23 — Task 012 positioning assessment (documentation only)

- Owner closed PR #33. PR #35 was merged as `5d053f7`; main CI run 51212041828 passed.
- Read-only audit of origin/main `5d053f7`. Saved as `docs/product/task-012-positioning-assessment.md`. Owner accepted the positioning "Renting is a lifecycle, not a payment."
- **Gate E1 not authorized** (owner, 2026-12-23).
- README rewritten in the owner's ten-section order. The previous developer and runtime section moved verbatim to `docs/development/local-runtime.md`.
- Stale claims removed:
  - agent renewal;
  - TestNet payment evidence for rentals;
  - RentalBase, AccessLib and SplitLib presented as if implemented here. They are now described as Solidity ideas ported to TypeScript, not contracts in this repo.
- `demo-storyboard.md` rewritten to the recorded MOCK recursive demo.
- `hackathon-requirements.md`: mapping table revised; status section appended.
- Roadmap row 005.6: stale text corrected.
- Correction recorded: the draft assessment cited the Global x402 Challenge's MainNet endpoint rule. That rule belongs to a different competition from AlgoBharat.
- Harvo and Crowd Tax are marked pending verification, because no public sources were found.
- No code, demo, payment-core or infrastructure changes. MOCK only.

## 2026-12-23 — PR #36 final documentation corrections

- **Refund wording.**
  - The MOCK runtime uses `ManualRefundSettlement` (`apps/composite-provider/src/settlement.ts:93`), which never submits a refund.
  - In demos, refunds are recorded as owed (REFUND_DUE) only. *Submitted* and *confirmed with evidence* are reached only in tests that use a mock refund backend.
  - README and the assessment now state that refund settlement is not implemented in the MOCK runtime.
- **Demo sequence verified.** A temporary script, kept outside the repo, used the existing e2e helpers unchanged against real local provider processes, on one fresh rental: reserve and activate → start the livestream → SIGKILL the livestream server → UNKNOWN/STALE with PARTIAL → restore → LIVE, COMPLETE, ACTIVE → release → every layer ENDED and every release obligation done.
  - Result: PASS, with 1 customer signature and 6 MOCK settlements.
  - Evidence file: `docs/demo/agent/t012-outage-restore-release-run.json`.
  - Storyboard and README now use this order. Both note that the recorded LLM sessions used the other order.
- **Competitive wording** qualified to what we reviewed. No market-wide claims.
- **Rental model scope.** Only exclusive time-bound slots and bundles of them are demonstrated. Space, digital access and subscription are future application areas.
- Documentation and one evidence artifact only. No source changes. MOCK only.

## 2026-12-23 — Task 013 demo video and submission package (Draft PR)

Owner decisions: D1 real Claude Code session alongside the dashboard; D2 make the repo public after a secrets scan; D3 YouTube, unlisted for review; D4 human English voice-over plus English captions.

- **Pre-publication scan** (read-only, all 150 commits):
  - gitleaks found 39 hits, all false positives: a deliberately invalid test renter key and SHA-256 fingerprints of mock tokens in the d2 transcripts.
  - None of the following appear anywhere in history: local paths, private email, API keys, PEM keys or mnemonics.
  - One public TestNet address appears in Phase 0 notes.
  - Visibility is **not changed** and waits for the owner.
- **Recorder.** New `npm run demo:video` (`apps/e2e/src/record-video.ts`): a real Claude Code session plus the live dashboard, both recorded live and placed side by side at 1080p. Each scene is checked against the dashboard API.
- **Post-production.** New `npm run demo:video:post`: title and closing cards around the uncut recording, plus SRT captions.
- **Takes.** Two rehearsals passed. Take 1 failed: the MCP server disconnected, the run was discarded, and the recorder now waits for the previous MCP process to exit. Take 2 passed with `problems: []` and runs 2:57.
- **New documents:** `docs/demo/EVIDENCE.md`, `docs/demo/video/README.md` (narration and take log), `docs/product/hackathon-submission.md`. README links to them.
- **Links checked.** dapp.ing returned 200. The Lora TestNet page returned 200; the transactions themselves were not queried, because no indexer access is allowed. DoraHacks returned 405 to automated requests and needs a manual check.
- **Checks.** Full tests 646/646, typecheck and lint pass. No product, payment core or GuardedSigner changes. MOCK only. Gate E1 not authorized.

## 2026-12-23 — Task 013 Take 3–5 (owner wording review)

- **Price wording.**
  - The catalog asset is Algorand TestNet USDC (ASA 10458941, 6 decimals), so `200000` = 0.2 USDC.
  - The shared skill (`integrations/payg-rentals/skills/payg-rentals/SKILL.md`) now converts base units and names that asset. It never writes "ASA units" or raw integers.
  - The recorder fails a run on raw base units, on "ASA units", or on 0.2 without "USDC".
- **Process wording.** "real local providers" → "real local provider processes" in the recorder header and on the title card.
- **Takes.**
  - Take 3 passed but ran 3:30, because the model was slower.
  - Take 4 failed (provider count not stated) and was discarded. The scene 2 prompt now asks for the provider count.
  - Take 5 passed (`problems: []`).
- **Post-production.** `demo:video:post` now shortens only thinking gaps longer than 5 s, down to 4 s, inside a scene. The edit list is `docs/demo/video/payg-demo-edits.json`: 8 cuts, 41.9 s. The captions are re-timed through it. The final cut is 2:46. The closing card states that thinking time is shortened.
- No product, payment core or GuardedSigner changes. Nothing uploaded or published. MOCK only.

- 2026-12-23: the owner approved Take 5, including the thinking-time cuts. Nothing uploaded or published; repository visibility unchanged; PR #37 not merged.

- 2026-12-23: final cut. The owner chose an AI voice (MiniMax, China region API; voice English_Trustworthy_Man), disclosed on the closing card. Captions burned into a band below a 90%-scaled picture. Title card 14 s, closing card 16 s. Total 2:55. Only narration text was sent to MiniMax; the key was read from a 0600 file and not logged. Nothing uploaded or published.

## 2026-12-23 — Task 014 Rental Operations Console (Draft PR)

- Branch `feat/014-ops-console` from main `58da054`. Product presentation only.
- **Scope.**
  - Dashboard page reorganised into Overview / Rentals / Payments / Activity. Wording and counting moved to the new pure module `public/present.js`.
  - The server gains one static file on the allow-list (`/present.js`).
  - No read-model, API, MCP, payment-core or GuardedSigner change. Diff for `apps/rental-mcp/src/payments/`: 0.
- **Tests.**
  - `dashboard-check.ts` now asserts Gates D1–D7 against the real topology: data integrity against the read model, recursive tree, outage / recovery / OUTDATED, payment honesty, zero side effects over repeated navigation, unchanged security checks, and no horizontal overflow at 1920, 1440 and 1366 px.
  - New unit test `dashboard-present.test.ts`: fixtures are validated by the read-model schemas. It covers pending, unknown and rejected payments and the refund stages, which the demo run never reaches.
- **Screenshots.** The Phase 1B screenshots were replaced by nine 1920×1080 screenshots of the console. README and the Task 012 assessment now point at `2-rental-explorer.png`.
- **Not displayed (not recorded by the runtime):** payer/payee addresses, outage and recovery times, release request time. Documented in `rental-visibility.md` §7.1.
- MOCK only. No TestNet, MainNet, wallet, key, signing, transaction or deployment. Gate E1 not authorized. Not merged.
- **PR #38 review follow-up (metric scope).**
  - "Active rentals" is renamed "Agent active rentals" and tagged **Global** (from `list_rentals` `counts.active`).
  - Every other metric is tagged **Selected rental**.
  - The overview context line states the split.
  - New unit test with three rentals (two active, one ended, the ended one selected): the global count stays 2 while the selected-rental metrics show the ended rental. The Playwright check asserts the scope of every tile.
  - No API, RentalReader, payment-core or GuardedSigner change.

## Task 014A — Phase A: TestNet vertical-slice wiring (offline only) — 2026-12-25

Owner approval: open a Phase A Draft PR, offline tests only (Task 014.1 specification). **No live step was executed.** No keystore, wallet, passphrase or private key was created, read or used outside throwaway test keystores with random seeds that are never funded. No algod, indexer or facilitator was contacted (algod/indexer are a fetch stub; the facilitator and chain on the provider side are the existing test mocks). Gate E1 remains **unauthorized**.

- **Gate E1 code lock.** `packages/rental-domain/src/gate-e1.ts`: `GATE_E1_ACK` derives from the SHA-256 of `docs/operations/testnet-live-procedure.md`; a test pins them together. MCP needs `PAYG_PAYMENT_MODE=live` + `PAYG_LIVE_ACK`; provider needs `PROVIDER_LIVE_SETTLEMENT=testnet` + `PROVIDER_LIVE_ACK`; `createProviderInstance` re-checks the ack. MainNet has no ack and is refused.
- **MCP live wiring.** `config.ts` live branch (https algod/indexer, absolute keystore path, declared payer, fd or FIFO passphrase channel — the MCP speaks JSON-RPC on stdin, so there is no prompt); `runtime/live-runtime.ts` `createLivePaymentRuntime` (KeystoreSigningBackend behind the unchanged GuardedSigner/PaymentCoordinator, with `chainEvidence` and `signerAudit` wired); `main.ts` live branch (allow-list guard, unlock before serving, key locked on exit, TestNet identity + USDC readiness or exit 5); `network-guard.ts` `installAllowListGuard` (loopback + exact algod/indexer hosts).
- **Provider.** `providerSettlementEndpoints` (primitive rental-server only; composites stay MOCK); startup refuses (exit 5) unless the chain identity is TestNet; chain-confirmation budget 10 × 2 s; Lora TestNet explorer links for chain evidence.
- **Evidence honesty.** New settlement labels `testnet` / `testnet_pending`: `testnet` needs provider confirmation **and** an independent indexer observation by the reader. Live readers refuse non-TESTNET provider views. Mode marker `TESTNET`. Dashboard wording, banner and explorer links follow the mode; only Lora TestNet transaction URLs are linked. `mcp:journal` derives its marker from the records.
- **Security-test change (flagged for owner review).** `testnet-signer.test.ts` "no MCP tool or server entrypoint exposes the keystore…" previously forbade any keystore reference in `main.ts`/`config.ts`/`runtime/*`. Phase A must wire the keystore there, so the scan now exempts exactly `main.ts` and `runtime/live-runtime.ts` and adds stricter checks: KeystoreSigningBackend constructed only in `live-runtime.ts`; unlock and the live runtime reachable only behind `cfg.live`; no env var named like a passphrase/seed/key anywhere in `apps/rental-mcp/src`; config carries no passphrase field. Tool-name and read-tool invariants are unchanged.
- **Validation.** 674/674 tests; typecheck, lint, build; `npm audit` 0 vulnerabilities; `git diff --check` clean; `demo:e2e` and `demo:dashboard` (MOCK) PASS; `git diff origin/main -- apps/rental-mcp/src/payments/` empty. Real-binary refusals: live without ack → exit 4; with ack and no passphrase channel → exit 3, before any network.
- **Owner review fix (PR #39, after `eed6a05`): Gate A2 scan restored.** The wholesale exemption is replaced by `apps/rental-mcp/test/source-scan.ts`, with rules applied to comment-stripped source.
  - **`config.ts`** is back under explicit scan, as a narrow allow-list. Allowed: the `PAYG_KEYSTORE` / `PAYG_UNLOCK_FD` / `PAYG_UNLOCK_FIFO` env names, `keystorePath`, the `unlock` descriptor, the `UNLOCK_*` / `KEYSTORE_PATH_REQUIRED` codes, and the noun "keystore" in two messages. Its other `env.*` reads must be one of 15 named variables, and dynamic env access is refused. Secret terms are rejected anywhere in code or strings: passphrase, password, mnemonic, seed / seed phrase, private / secret / signing / raw key, key material, `signMessage`, `UnlockedKey`, `unlockKeystore`, `KeystoreSigningBackend`. Env names matching PASS / PWD / SEED / MNEMONIC / PRIVATE / SECRET / SIGNING / KEY / SK are rejected too. The one exemption is the URL check that rejects credentials (`u.username || u.password`). Two messages were reworded to drop "passphrase" and "signing key".
  - **`main.ts` and `runtime/live-runtime.ts`** are no longer exempt. Each sensitive reference is pinned by an exact count. Seeds, mnemonics, private keys, `signMessage` and any env access are forbidden. `new KeystoreSigningBackend(` exists in exactly two places: `runtime/live-runtime.ts` (once) and the existing opt-in CLI `payments/live/optin-run.ts` (PR #10, unchanged). The unlock and the live runtime are reachable only inside `if (cfg.live)` / `cfg.live && key`. The mock runtime is built with `(cfg, store, log, redactor)` only, and refuses non-mock mode.
  - **Other `runtime/*` files, `server.ts`, `read-tools.ts` and the dashboard entrypoint** keep the original strict no-keystore / no-unlock / no-passphrase scan. The tool-name and read-tool invariants are unchanged.
  - **Negative fixtures:** 24 invalid config sources and 8 invalid wiring sources, all rejected. Mutation check on the real files: a passphrase env var, a `seedPhrase` field, a signing-key env var, a key passed to the mock runtime and a second backend construction each fail the suite. Validation: 677/677 tests.
- **Owner follow-up (PR #39, after `3a5bc87`).** The owner approved the two-file `KeystoreSigningBackend` construction list (`runtime/live-runtime.ts` and the PR #10 opt-in CLI `payments/live/optin-run.ts`). The wiring scanner was then extended; test files only, no production code changed.
  - **Forbidden in `main.ts` and `live-runtime.ts`:** `password`, `passwd`, `pwd`, raw key, key material and secret key.
  - **Pinned by exact count:** every other `secret` identifier. This covers the existing journal secrets store (`SecretsStore`, `registerJournalSecrets`, `secrets`, `EXIT_SECRETS`).
  - **`process` in the wiring files** may only be followed by `.exit`, `.on`, `.pid` or `.getuid`. Also refused: `["env"]`, `Reflect.get`, `globalThis`, `Object.entries(process)` and destructuring of `process`.
  - **`config.ts`** may use `process.env` only as `loadConfig`'s default argument. This closes a gap the new fixtures found: `const { X } = process.env` bypassed the env allow-list.
  - **Passphrase path:** `readPassphraseFromFd` stays allowed at its pinned count only.
  - **Fixtures:** 19 new invalid wiring fixtures and 5 new invalid config fixtures are rejected. 11 mutations planted in the real files each failed the suite. Validation: 677/677 tests.
- **Owner follow-up: PR #39 final documentation review (docs plus the pinned hash only).**
  - **Changes:**
    - The procedure example now uses a full absolute `PAYG_KEYSTORE` path, because MCP clients do not expand `~` and `config.ts` refuses relative paths.
    - `payment-authorization.md`: the `live` row now describes ack-gated live mode, and the Task 014A section is renumbered §6h (it had duplicated §6g).
    - The `local-runtime.md` and `README.md` live-mode wording now mention the ack and that the TestNet path has not been run.
  - **New Gate E1 ack:** the procedure changed, so its pinned SHA-256 in `gate-e1.ts` is now `22d5bd4cb2fce45bd4bb364505dff3691c0ba670fea4e418ced07f391ef58527`, giving ack `gate-e1:testnet:22d5bd4cb2fce45b`. The previous ack (`…a6326a579e12b248`) no longer unlocks live mode.
  - **Scanner limitation (owner note):** `apps/rental-mcp/test/source-scan.ts` is a regex-based static scanner, not a TypeScript AST analysis. With its exact counts, negative fixtures and mutation checks it guards against the listed misuses, but it does not prove every code path safe. Further hardening should use AST-based checks rather than more regexes.

## Gate E1-pre — facilitator read-only verification — 2026-12-25

- **Request:** one `GET https://facilitator.goplausible.xyz/supported` at 2026-12-25T12:24:56Z. HTTP 200, `application/json`, 1370 bytes, SHA-256 `f00f0e6e2cb0c6dfa45e2d1f6e3ceaac7c4fea70a46462125a0f68a77e8d9d8e`. The raw response is stored unmodified in `docs/operations/evidence/e1-pre/`.
- **Verified:** Algorand TestNet network support (`algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe`) and x402 v2 `exact`.
- **Advertised only:** the fee payer `ZMFK2OI7…A22AA`, the same address as in Phase 0. Whether it actually pays fees is unverified until a real payment.
- **Unverified:** USDC ASA 10458941 support, because `/supported` does not list assets.
- **Verdict:** PASS against procedure step 0.2.
- **Unchanged:** the live procedure, the Gate E1 ack (`gate-e1:testnet:22d5bd4cb2fce45b`), source code and configuration.
- **Not done:** no wallet, keystore, key, funding, opt-in, signing or transaction. Gate E1 remains unauthorized.

## Gate E1-1 — TestNet accounts and approved endpoints — 2026-12-26

- **Operator machine:** the owner's Mac. Never the Orca dev container (`orca-lab`), which agents can read and which has GitHub access.
- **Accounts (E1-1, owner-run, offline):** two new keystores created with `apps/rental-mcp/src/cli/keystore-create.ts` under `~/.payg-signer/` (directory 0700, files 0600, outside the repository). The owner typed each passphrase at the no-echo prompt in their own terminal; no agent saw a passphrase, key or keystore content.
  - payer: `JJKAINRZUJIYXIONO6LQMR5OIP7ZHF7T5X2CVMVDBNMFCORKD3UWQXEXUA`
  - provider: `YB4JVEWAP3ORR63VPKMG6WGGW6SJGKUE3SCAGB3PQDO3IRNLIBLIBSBIRQ`
  - Both verified by an operator check (not in the repository) that printed only results: regular owner-only file, outside the repository, only the expected fields, no plaintext key fields, TestNet only, AES-256-GCM, scrypt 2^17, wrong passphrase refused, decrypts with the passphrase, decrypted key matches the address, key locked afterwards.
  - A first payer keystore (`Y632XX7L…CCXU4`) was deleted by the owner before any funding. It holds nothing and is not used.
  - The Phase 0 wallet was not used or read.
- **Approved public TestNet endpoints (procedure precondition 5).** These are the only endpoints to configure for Gate E1:
  - algod: `https://testnet-api.algonode.cloud`
  - indexer: `https://testnet-idx.algonode.cloud`
  - facilitator: `https://facilitator.goplausible.xyz`
- **Not done:** no network call, funding, opt-in, signing or transaction. E1-2 (funding) and every later step need separate owner approval.
- **Unchanged:** the live procedure, the Gate E1 ack (`gate-e1:testnet:22d5bd4cb2fce45b`), source code and configuration.

## Gate E1-2 to E1-5 — first TestNet rental — 2026-12-26

Owner-approved step by step (E1-2a, E1-3, E1-2b, E1-4, E1-4b, E1-5). Operator machine: the owner's Mac. The owner typed every passphrase in their own terminal (no-echo prompt, or a FIFO written with `read -rs`); no agent saw a passphrase, key or keystore content. Raw evidence: `docs/operations/evidence/e1/`.

- **E1-2a funding (ALGO):** each account received 10 TestNet ALGO from the dispenser (the procedure said ≤ 0.2; test funds, recorded as a deviation).
- **E1-3 USDC opt-in:** payer `V2U5RUPE3MVCXPH6CE34XTGNZIN5S3NO3NNCPYFKEKBNKRZ7UZHA` (round 70586929), provider `BGL2QFZLSMGP7IXMS7OHP7PWGF4EQRCDIGWA2SJNKGL4ENO4Q7PQ` (round 70586947), fee 1000 µALGO each. The CLI reported `unknown` about 2 s after submission although both confirmed within seconds; a re-run of the same command recovered the journaled attempt without re-signing. One provider attempt stopped before signing (wrong passphrase).
- **E1-2b funding (USDC):** the Circle faucet sent 20 TestNet USDC to the payer (the procedure said ≤ 0.10; recorded as a deviation; the run itself spent 0.05).
- **E1-4 rental:** provider (`rental-server`, `PROVIDER_LIVE_SETTLEMENT=testnet`) and device-sim on 127.0.0.1; the real `rental-mcp` in live mode, ack `gate-e1:testnet:22d5bd4cb2fce45b`, policy maxPerTx 50000, recipient = provider only, TestNet USDC only.
  - Rental `rnt_eb7f1b4c-69fb-4f01-8931-d385b02ba76d`, `dev-scope-01`, 300 s: HELD → ACTIVE → `measure` → ENDED (released).
  - Payment `5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ`: 0.05 USDC payer → provider, **fee 0**, confirmed round 70587431, group `NjTvdH+eZRnUVBNoz2lSgeQS8399Gj46cDpCe1WvNhM=`, firstValid/lastValid 70587429/70587441. Journal `proposed → authorized → signed → submitted → confirmed`, one signature, one submission.
  - **Verified now (open after E1-pre):** facilitator fee sponsorship (fee payer `ZMFK2OI7…` paid 2000 µALGO in the group) and TestNet USDC support.
  - Provider record: `evidenceSource: chain`, Lora TestNet link. Balances after: payer 19.95 USDC, provider 0.05 USDC; ALGO unchanged on both.
  - Two earlier MCP starts ended before any network access: the driver's 60 s connect timeout (one orphaned MCP blocked on the FIFO was stopped by the agent), and a wrong passphrase (`KEYSTORE_DECRYPT_FAILED`).
- **E1-4b / finding:** the customer settlement label is `testnet_pending`, not `testnet` (procedure §8 lists this as an abort condition; it is recorded, not hidden). Cause: `apps/rental-mcp/src/payments/live/indexer.ts` refuses indexer answers carrying a `next-token`, which Algonode returns even for a single-result `txid` search, so the MCP's independent chain observation is `unknown`. Reproduced read-only. Fixing it touches `payments/` and needs owner approval.
- **Unchanged:** source code, configuration, the live procedure and the Gate E1 ack. No MainNet contact. No deployment.
