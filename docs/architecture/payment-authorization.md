# Payment Authorization & Signing Foundation (Task 005.3)

Status: **foundation implemented with mocks; awaiting owner review.** No production signer exists, no MCP payment tool is exposed, and nothing here signs a real transaction or talks to a network. Since Task 005.4, the payment is a **real Algorand transaction**: it is built and validated with the pinned Algorand SDK, and the mock signer wraps those exact bytes in a SignedTransaction with a fake (non-Ed25519) signature (§6d).

Code: `apps/rental-mcp/src/payments/`. Normative context: `system-architecture.md` §3–4 (key custody, execution order), `agent-provider-interaction.md` §2 (tools, policy), ADR P25 (manual facilitator settlement).

## 1. Fit with the existing lifecycle
- **Provider side is unchanged.** The provider settles through its facilitator (P25), and its claim is keyed by txid, so a resubmitted payment with the same bytes returns the stored result.
- **What this task adds** is the agent-side path that produces the signed `axfer`:
  - an intent;
  - a policy decision;
  - a guarded signature;
  - a journal;
  - a submitter interface.
- **The production submitter is not implemented.** It would POST the signed payload as `PAYMENT-SIGNATURE` to `/rentals/{id}/activate` and translate 200/202/4xx into `confirmed`/`pending`/`rejected`. It reuses the provider's existing idempotency and adds no settlement logic.
- **Intent fields come from existing records.** The reservation record supplies `rentalId`, `amount`, `payTo`, `asset` and `holdUntil`; the provider's x402 `PAYMENT-REQUIRED` requirements supply the quote. No new provider API is needed.
- **P24 decision (Task 005.3.1): this implementation never re-signs.**
  - P24 allows re-signing only after `lastValid` has passed **and** chain absence is confirmed. None of that is implemented.
  - A payment that is signed, submitted or unknown is only ever resolved with its original bytes and txId.
  - When a payment becomes unresolved or expires, no new paymentId is created automatically, and no replacement payment is made.
  - Replacement-payment behavior requires an explicit owner decision (a new ADR) before anyone implements it.

## 2. Trust boundaries
```
 LLM / MCP tool handler  ──(paymentId reference only)──►  PaymentCoordinator  (payment core)
                                                            │  PolicySource (owner-edited policy.json, 0600)
                                                            │  PaymentAuthority (in-memory HMAC key)
                                                            │  PaymentJournal (payments.json, 0600, provider-bound)
                                                            │  ChainParamsSource (genesis, round anchor, fees; mock only) ── trusted input
                                                            │  algorand.ts: buildPaymentGroup / validatePaymentGroup (decodes bytes)
                                                            ▼
                                                  GuardedSigner ──(exact unsigned bytes)──► SigningBackend (injected; mock only)
                                                            │   ◄──(signed txn: inner bytes must be identical)──
                                                            │
                                                            ▼
                                                  PaymentSubmitter (injected; mock only)
```
- **Tool handlers.** A tool handler never sees transaction bytes, keys or authorizations, and cannot pass bytes in. Any future tool takes a `paymentId` or `rentalId`.
- **Authorization.** The `PaymentAuthority` key exists only in memory. The signer receives a *verifier*, never the key. Authorizations do not survive a restart: a payment that was authorized but not signed is re-authorized against the current policy.
- **Independent signer checks.** `GuardedSigner` re-checks everything on its own before every signature:
  - a backend exists; there is **no fallback**;
  - the authorization MAC is valid;
  - the intent schema is valid and unexpired;
  - the intent hash equals the authorized hash;
  - the current policy hash equals the authorized policy hash;
  - the policy's static rules still pass;
  - (Task 005.4) the transaction plan hash equals the authorized `txnHash`, and the plan's **bytes** pass `validatePaymentGroup` again, immediately before the backend call. The backend's output must be a SignedTransaction whose inner bytes are identical to the authorized ones, with the authorized txId (§6d).
- **Keys.** No private key is read from MCP configuration, environment variables or files by this code. A production backend (wallet, KMS, hardware) is a later, owner-approved step.

## 3. Payment intent
`PaymentIntent` v1 is a strict object: `paymentId`, `requestId`, `rentalId`, `providerUrl`, `network` (CAIP-2), `payer`, `recipient`, `asset.asaId`, `amount`, `expiresAt`, `purpose`, `createdAt`.
- **Amounts** are canonical decimal strings in integer base units (`^[1-9][0-9]*$`) and are compared as `BigInt`. No floats anywhere.
- **`buildIntent(reservation, quote)`** refuses any of these: a different provider, rental, network, recipient, asset or amount, or an expired quote. `expiresAt = min(quote.expiresAt, holdUntil)`.
- **Binding** to provider, network and payer is checked again by the coordinator.
- **`intentHash`** is SHA-256 over canonical JSON (keys sorted). One paymentId is bound to one intent hash; a reused paymentId with other parameters gives `DUPLICATE_PAYMENT_ID`.

## 4. Spending policy (deny by default)
- **Source.** `policy.json` in the secrets home (0600, owner-checked, never created automatically), or an injected object. A missing policy means `POLICY_MISSING`, so everything is denied. Empty allow-lists allow nothing.
- **Rules:**
  - `amount ≤ maxPerTx`;
  - `sessionSpent + amount ≤ maxPerSession`;
  - `daySpent + amount ≤ maxPerDay`;
  - provider ∈ `allowedProviders`, recipient ∈ `allowedRecipients`, `{network, asaId}` ∈ `allowedAssets`, network ∈ `allowedNetworks`.
- **What counts as spend.** The sum is over payments in `authorized`, `signed`, `submitted`, `unknown` and `confirmed` with an allow decision. Unknown payments count, because they may have paid.
- **Windows.** A session is one coordinator `sessionId`. A day is the UTC calendar day of the authorization time.
- **Atomicity.** The decision is made inside the journal's locked update, so two concurrent payments cannot jointly exceed a limit.

## 5. Journal and state transitions
```mermaid
stateDiagram-v2
  [*] --> proposed
  proposed --> authorized: policy allow (fresh authorization)
  proposed --> rejected: policy deny / intent altered
  authorized --> authorized: re-authorize after restart
  authorized --> signed: signer OK, bytes+txId persisted
  authorized --> rejected: signer refused/failed
  signed --> submitted: attempt recorded, then sent
  signed --> unknown
  submitted --> confirmed: submitter/lookup confirmed
  submitted --> unknown: timeout / lost response / pending
  submitted --> rejected: definitive refusal (never executes)
  unknown --> submitted: resubmit SAME bytes
  unknown --> confirmed
  unknown --> rejected: definitive evidence only
  confirmed --> [*]
  rejected --> [*]
```
- **Storage.** `payments.json` uses the same owner-only file machinery as the secrets store (`protected-file.ts`): 0700/0600, atomic write with the directory-fsync rule, an owner-only lock with no takeover, and binding to the provider URL.
- **Record contents:** the intent, its hash, the authorization decision (allow/deny, reasons, policy hash), the signature (`txId`, signed bytes, signer id), submission attempts and the last result, the outcome, and a timestamped history.
- **Signed bytes** are registered with the redactor on every load and never appear in logs or public statuses.
- **Monotonic.** `confirmed` and `rejected` have no exits, and a signed payment never returns to `proposed` or `authorized`. A late timeout or refusal after confirmation is ignored.

## 6. Submission and recovery
1. Validate the intent and its binding.
2. Record it as `proposed`.
3. Evaluate the policy under the lock, then record `authorized`.
4. Sign through `GuardedSigner`.
5. **Persist the signed bytes and txId (`signed`).** If this write fails, nothing is submitted.
6. **Persist the attempt (`submitted`).**
7. `submit`.

- **Uncertain outcomes.** A throw, timeout, invalid result or pending answer makes the payment `unknown`. A retry of `pay()` resubmits the **same bytes**. `recover()` and `recoverAll()` first look the txId up, and resubmit the same bytes only if the lookup is still pending.
- **Never re-signed.** A signed payment is never signed again, in this process or any other.
- **Concurrency.** Calls for one paymentId share a single flight within a process. Across processes, the journal lock serializes state changes, and duplicate resubmissions carry the same txId, which the submitter must treat idempotently.
- **Tests.** Child-process tests crash a process mid-submission, restart it, and run two concurrent recoveries: the result is one signature and one transaction.

## 6a. Cross-process signing exclusivity (Task 005.3.1)
- **The claim.** In one locked journal update, the payment is authorized and a durable `signingClaim {claimId, pid, host, claimedAt, policyHash}` is written. Only the process that wrote that `claimId` calls the signer. The in-process single-flight map is now only an optimization.
- **Other callers sign nothing.** Another process, or this process after its own attempt ended, gets a sanitized error:
  - `SIGNING_IN_PROGRESS` (retryable): the claim holder may still be running;
  - `SIGNING_CLAIM_UNRESOLVED`: the holder is gone (a dead PID on this host, or this very process).
- **No automatic takeover.** A dead PID or an elapsed timeout does not prove the signer stopped: a remote backend may still finish. The claim is released only:
  1. atomically with persisting the signed bytes (`signed`); from then on every process uses exactly those bytes;
  2. by a guard refusal raised **before** the backend call (`PRE_BACKEND_CODES`), which provably signed nothing;
  3. by rejection: a guard refusal, or a backend `DefinitiveSigningFailure`; an ambiguous backend outcome keeps the claim (§6a.1);
  4. by the owner through `resolveSigningClaim` (§6a.2): never while the holder may be alive, and only with confirmation plus evidence.
- **Persistence failure after signing.** The claim stays, the in-memory bytes are discarded unsent, and the payment is fail-closed until the owner resolves it.

## 6a.1 Signing outcome classification (Task 005.3.2)
Once `SigningBackend.sign()` has been invoked, a throw does **not** prove that nothing was signed: the signer may have timed out after completing, the connection may have dropped after the result existed, or the result may have been lost. The interface therefore classifies outcomes explicitly:

| Outcome | How it is recognized | Result |
|---|---|---|
| **Pre-backend rejection** | Guard refusal (`PRE_BACKEND_CODES`); the backend was never called | Claim released. `POLICY_CHANGED` allows re-authorization; anything else rejects the payment |
| **Definitive backend failure** | The backend throws `DefinitiveSigningFailure`: its contract guarantees no signature was or will be produced | `rejected` (`SIGNER_FAILED`), claim released |
| **Ambiguous** | Any other throw or timeout, a lost response, a malformed or incomplete result, an unexpected error, or the process dying after invocation | Claim **kept** and marked `status: "outcome_unknown"`; `SIGNING_OUTCOME_UNKNOWN` (not retryable) |

**After an ambiguous outcome:**
- Every later `pay()`, from any process, gets `SIGNING_CLAIM_UNRESOLVED`, and `recover()` skips the payment. Signing is never retried.
- Errors never claim that nothing was signed.
- Only `resolveSigningClaim(..., { ownerConfirmsNoSignatureExists: true })` releases the claim, and it rejects the payment. The owner must base that confirmation on evidence outside this process, such as the signer's audit log or a chain check.

**Contract for a production backend:** throw `DefinitiveSigningFailure` only when the refusal happened before any key use. If in doubt, throw anything else.

## 6a.2 Owner resolution (Tasks 005.3.3, 005.3.4)
`PaymentCoordinator.resolveSigningClaim(paymentId, ClaimResolution)` is an owner-only API. It is not an MCP tool and is never called automatically. `pay()` and `recover()` can never bypass an unresolved claim.

### Which situations can be resolved at all
| Situation | Journal | What happens |
|---|---|---|
| No signature was ever produced | `authorized` + claim | Resolvable; `reauthorize` only with signer-audit proof |
| A signature may exist but was never persisted (crash, lost response, malformed result) | `authorized` + claim (`signing` / `outcome_unknown`) | Resolvable; `reauthorize` refused unless the signer proves `no_signature`; replacement only through `void_expired` |
| Signature persisted, not yet submitted | `signed` | **Not resolvable** (`NO_UNRESOLVED_CLAIM`); `pay()` / `recover()` submit the original bytes |
| Submitted, not yet confirmed | `submitted` / `unknown` | **Not resolvable**; recovered by txId with the original bytes |
| Definitively expired and absent | `authorized` + claim, after the window | `void_expired` |

### Resolution state machine
```
                       authorized + signingClaim  (unsigned)
                                    │
   preconditions (all dispositions; re-checked inside the journal lock):
     same host → holder PID dead and not mid-flight   else CLAIM_OWNER_ALIVE
     other host → remoteSignerConfirmedStopped        else REMOTE_EVIDENCE_REQUIRED
     the same claimId is still unresolved             else NO_UNRESOLVED_CLAIM
                                    │
     ┌──────────────────────────────┼──────────────────────────────────┐
  abandon                      reauthorize                        void_expired
  (no further evidence)        intent unexpired                   now > intent.expiresAt + VOID_GRACE_SEC
                               AND SignerAudit = no_signature     AND ChainEvidence = absent_final
     │                              │                                  │
  rejected                     authorized (no claim,              rejected
  SIGNING_ABANDONED            no authorization) → next pay()     VOID_EXPIRED_ABSENT
  replacement: NOT permitted   needs a FRESH authorization +      replacement: permitted with a NEW
                               new claim; signs once              paymentId created by the owner
```

### Evidence required for each path
| Disposition | Owner statement | Verified by code | Refusals |
|---|---|---|---|
| `abandon` | `ownerAcknowledgesSignatureMayExist: true` and an evidence reference | Only the preconditions; it removes the ability to sign and asserts nothing about the chain | — |
| `reauthorize` | `ownerConfirmsNoSignatureExists: true` and an evidence reference | Intent unexpired **and** `SignerAudit.verdict = "no_signature"`, meaning the signer guarantees it never produced and never will produce a signature for this intent | `REAUTHORIZE_INTENT_EXPIRED`; `REAUTHORIZE_EVIDENCE_INSUFFICIENT` for `signature_exists`, `unknown`, a missing audit source, or a throw or garbage answer |
| `void_expired` | `ownerConfirmsChainChecked: true` and an evidence reference | **Since Task 005.4.1:** the journaled transaction (txId, lastValid) exists, **and** a chain observation reports the txId absent **at a round strictly greater than lastValid** (classified by the coordinator, §6e). `now > intent.expiresAt + VOID_GRACE_SEC` is only a cheap precondition, never sufficient | `VALIDITY_WINDOW_OPEN` (the chain is not asked); `NO_TRANSACTION_BOUND`; `ROUND_WINDOW_OPEN` (absent, but round ≤ lastValid); `CHAIN_ABSENCE_UNPROVEN`; `PAYMENT_ON_CHAIN` (reconcile, do not resolve) |

**Chain absence is never evidence for `reauthorize`.** Inside the window, absence is only temporary, and a signature that exists could still land. After the window, `void_expired` works because any signature produced for the intent can no longer be valid. That relies on the **backend validity contract**: a transaction signed for an intent must have its validity end (`lastValid`) no later than `intent.expiresAt`.

`void_expired` is the only path that marks `replacementPermitted`. Even then, the same paymentId is never signed again: a replacement is a new paymentId with a new quote, created explicitly by the owner.

### Concurrency and audit trail
- Evidence is gathered first, outside the lock. Then one locked update re-checks the preconditions and that the **same claimId** is still unresolved, before changing state. Concurrent resolvers in any process serialize: exactly one succeeds, and the others get `NO_UNRESOLVED_CLAIM`.
- After `reauthorize`, concurrent `pay()` calls race for the new claim at the authorization linearization point, so only one signs.
- Every resolution is appended to the record's `claimResolutions`, which is never rewritten. Each entry holds:
  - the resolved claim (claimId, PID, host, status);
  - the disposition, the evidence reference, `signerVerdict` and `chainVerdict`;
  - `replacementPermitted`;
  - the resolver's PID and host, and the time.

  `history` keeps the "signing outcome unknown" and "owner resolution" notes alongside it.

### Remaining limitations
- `SignerAudit` and `ChainEvidence` are interfaces with test mocks only. Their production implementations must honor the contracts above: `no_signature` only with a guarantee, `absent_final` only from a final view past `validUntil`.
- ~~The validity contract is not enforced on the bytes.~~ **Since Task 005.4 it is enforced** on the decoded bytes (§6d), at build time and immediately before signing. What remains is a residual assumption: rounds last at most `MAX_ROUND_SEC` (a stall could keep a transaction valid past `expiresAt`), and the anchor comes from a trusted chain source.
- Cross-host liveness still relies on the owner's `remoteSignerConfirmedStopped`. A reused PID refuses resolution (fail closed).

## 6b. Policy snapshot consistency (Task 005.3.1)
- **Snapshots.** `loadPolicySnapshot()` loads the policy once, deep-copies it, parses it, deep-freezes it and hashes it. The decision is made against that frozen object, and its hash is bound into the authorization and the claim.
- **Authorization linearization point.** The single locked journal update that:
  - reads cumulative spend;
  - evaluates the snapshot;
  - writes `authorized` together with `signingClaim`;
  - issues the HMAC authorization (`expiresAt = min(intent expiry, now + 60 s)`).
- **Signature-validity linearization point.** The signer's own re-read of the **current** policy immediately before the backend call. A hash mismatch gives `SIGNER_POLICY_CHANGED`, and the coordinator then:
  - voids the authorization (`authorized → authorized`, note "authorization void: policy changed");
  - releases the claim;
  - returns `POLICY_CHANGED` (retryable).

  The next attempt is a new authorization against a new snapshot, with spend limits re-evaluated.
- **What still applies.** A policy edit after the signer's re-read applies to later payments. A stale snapshot cannot authorize later, because the authorization lasts 60 s and is bound to the snapshot hash.

## 6c. Expired intents (Task 005.3.1)
`pay()` checks the schema and binding, then looks up the paymentId **before** looking at expiry:

| Situation | Result |
|---|---|
| Existing payment, different intent hash | `DUPLICATE_PAYMENT_ID` |
| Stored intent ≠ its stored hash | `INTENT_ALTERED` |
| `signed` / `submitted` / `unknown` | Recover with the original bytes, even after expiry; never re-signed |
| `confirmed` / `rejected` | Status only |
| Unsigned, holds a signing claim | `SIGNING_IN_PROGRESS` / `SIGNING_CLAIM_UNRESOLVED` |
| Unsigned and expired | Becomes `rejected` (`INTENT_EXPIRED`) |
| New and expired | `INTENT_EXPIRED`, nothing recorded |

## 6d. Algorand transaction construction and byte-level validation (Task 005.4)
Code: `apps/rental-mcp/src/payments/algorand.ts`, using `@algorandfoundation/algokit-utils` **10.0.0-alpha.46**. This is the SDK already pinned through `@x402/avm` 2.34.0, now an explicit exact dependency of `rental-mcp`; no new package was downloaded. This matches what the provider and facilitator accept: the same SDK, and the same group shape as the `@x402/avm` client and Phase 0.

### Construction (`buildPaymentGroup(intent, chainView, now, limits)`)
| Item | Value |
|---|---|
| Network | `NETWORKS` registry. **TestNet only**: genesis hash `SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=`, genesis id `testnet-v1.0`; the CAIP-2 reference is its prefix. MainNet is absent, so it is refused |
| Group, with a fee payer (x402 `extra.feePayer`, now `intent.feePayer`) | `[fee-payer pay: sender = receiver = feePayer, 0 ALGO, fee = Σ max(feePerByte × size, minFee)]`, then `[payer axfer, fee 0]`, with a group id. `paymentIndex = 1`. Phase 0 shape (axfer fee 0, group fee 2000 µALGO) |
| Group, without a fee payer | A single axfer whose fee the payer pays. Allowed only under an explicit `maxPayerFee`; the **default ceiling is 0**, so it is refused |
| Payment | `axfer`, sender = `intent.payer`, receiver = `intent.recipient`, ASA = the network's USDC (**10458941**), amount = `BigInt(intent.amount)`. Must be in `[1, 2^64−1]`; no `Number` conversion anywhere |
| `firstValid` | Anchor round (a round from algod and that block's timestamp) |
| `lastValid` | `min(anchorRound + ⌊(intent.expiresAt − anchorTime) / MAX_ROUND_SEC⌋, firstValid + 1000)`, with `MAX_ROUND_SEC = 5` (TestNet ≈ 2.8 s). If rounds last at most 5 s, round `lastValid` is produced no later than `intent.expiresAt` |
| `lease` | `sha256("payg/lease/v1\n" ‖ intentHash)`. Binds the bytes to the intent, and on chain allows at most one confirmed transaction per (payer, lease) while it is valid |
| `note` | Fixed `payg-x402-payment-v1` (fee payer: `payg-x402-fee-payer-v1`). No ids, timestamps or other data |
| Forbidden | `rekeyTo`, asset close-to, clawback `assetSender` (and close / rekey on the fee payer transaction) |

The same inputs always produce the same bytes and txId.

### Validation (`validatePaymentGroup(plan, intent, now, limits)`)
It decodes the **bytes** and never trusts plan metadata; the metadata is only compared against what the bytes say.
1. Each element must be canonical base64. It is decoded with the SDK, and its **canonical re-encoding must be byte-identical**. This matters because the SDK silently drops unknown fields and accepts non-canonical encodings, which would otherwise allow field smuggling (tested).
2. Group shape: 2 transactions with a fee payer, 1 without, and the payment at `paymentIndex`.
3. Payment checks:
   - type `axfer`;
   - genesis hash and genesis id;
   - sender, receiver, ASA and exact amount (bigint);
   - no rekey, close-to or clawback;
   - payer fee: 0 when sponsored, else `≤ maxPayerFee`;
   - lease and note.
4. Validity:
   - `1 ≤ firstValid ≤ lastValid`, with `lastValid − firstValid ≤ 1000`;
   - `firstValid ≤ anchor + 1`;
   - **`lastValid ≤ anchorRound + ⌊(expiresAt − anchorTime)/MAX_ROUND_SEC⌋`**;
   - the intent is unexpired, and the anchor is not in the future (30 s skew allowed).
5. Fee payer checks:
   - a 0-ALGO self-payment by `intent.feePayer`;
   - `feePayer ≠ payer`;
   - fee ≤ 2 × 5000 µALGO (the facilitator's cap);
   - same validity as the payment;
   - the group id is recomputed with the SDK and must match every member.
6. The txId is computed from the bytes and must equal `plan.txId`; the group id and the first/last valid rounds must equal the plan's.

**When it runs:**
- after building;
- in `GuardedSigner`, **immediately before every backend call**, against the authorized plan;
- on the backend's output, through `checkSignedPayment`. The output must be a SignedTransaction whose inner transaction is **byte-identical** to the authorized bytes, with a plain 64-byte `sig` (no msig, lsig or `authAddress`) and the authorized txId.

A mismatch in the backend's output means something was signed that was not authorized, so it is treated as `SIGNER_OUTCOME_UNKNOWN`: the claim is kept, nothing is submitted, and owner resolution is required.

### Binding into authorization and journal
- **Authorization.** The authorization MAC now covers `txnHash = planHash(plan)`: sha256 of the group bytes, the payment index and the anchor. Any other plan gives `TXN_ALTERED` before the backend is called.
- **Journal.** The plan (`transaction`: the group, txId, group id, first/last valid rounds and the anchor) is written **at the authorization linearization point**, in the same locked update as the authorization and the claim. The txId that any signature under that claim would have is therefore on record **before signing**: ambiguous outcomes and `void_expired` chain evidence can query that exact txId and its `lastValid`. `claimResolutions` entries record it too.
- **After signing.** `signature.txId` must equal `transaction.txId`. `signature.paymentGroupB64` holds the x402 `paymentGroup` (the unsigned fee-payer transaction plus the signed payment), which is submitted and resubmitted unchanged.
- **Signed payments are never rebuilt.** Recovery uses the stored bytes even if the chain anchor has moved; this is tested. Re-authorizing an **unsigned** payment (after a pre-backend refusal or an owner `reauthorize`) builds a new plan, and history records `replaces unsigned plan <old txId>`.

## 6e. Payment safety closeout (Task 005.4.1)

### A1. Chain rounds, not wall-clock time, close a transaction's window
Five different times are kept apart:
- **intent `expiresAt`** (wall clock; the payment request's deadline);
- **authorization `expiresAt`** (wall clock, 60 s; the authorization's own lifetime);
- **transaction `firstValid` / `lastValid`** (chain rounds, journaled with the plan);
- **the observed chain round** (from the evidence source).

`MAX_ROUND_SEC = 5` is a **planning estimate** used to choose `lastValid`. It is not a guarantee, and nothing treats it as proof that a window has closed.

`ChainEvidence` now returns a raw observation `{ status: absent | present | unknown, observedRound }` for the exact journaled txId. The coordinator classifies it:
- `absent` with `observedRound > lastValid` → `absent_final`;
- `absent` with `observedRound ≤ lastValid` → `absent_window_open` (refused: `ROUND_WINDOW_OPEN`);
- a missing or malformed round, a throw, or an unknown answer → `unknown`.

A record without a journaled transaction cannot be voided (`NO_TRANSACTION_BOUND`). The deciding round is recorded in `claimResolutions[].chainObservedRound`.

**Remaining trust:** the observation source must answer txId presence and current round from one consistent view, for example an indexer search that carries its own `current-round` [V Phase 1 server pattern]. No production source is implemented yet.

**Gate A1.1 (authoritative absence).** `round > lastValid` together with "not found" is still not enough. The observation must also report the round range it **actually searched** (`searchedFromRound`, `searchedToRound`). `absent_final` requires all of:
- `searchedFromRound ≤ firstValid`;
- `searchedToRound ≥ lastValid`;
- `observedRound` (the round the source is synchronized through) `≥ searchedToRound` and `> lastValid`.

These do not qualify, and each is classified `unknown`, which keeps the claim and the exposure:
- a generic 404 (no range);
- a partial range;
- a lagging source (synced below its claimed range);
- malformed values.

**Requirements on the future live adapter** (Task 005.5):
- one consistent backend view per answer: an indexer search by txid with `min-round = firstValid` and `max-round = lastValid`, returning its own `current-round`;
- report the searched bounds exactly as queried;
- never infer absence from an HTTP status alone;
- answer `unknown` on any inconsistency.

### A2. Signed transactions are cryptographically verified
`checkSignedPayment` verifies the Ed25519 signature over Algorand's signing message `"TX" ‖ msgpack(txn)`, against the sender's public key. The bytes are identical to the authorized bytes, and their sender was validated as `intent.payer`.

Refused: multisig, logicsig, rekeyed `authAddress`, a wrong key, a wrong message, a modified signature, and forged 64-byte values. Each is a `TXN_SIGNATURE_INVALID` ambiguous outcome, and the claim is kept.

The mock backend now signs with an **ephemeral test-only Ed25519 key**: 32 random bytes per test run, in memory and in the test process environment only. Child processes of the same run inherit it. It is never written to disk or reused. There is still no production signer.

### A3. Financial exposure is separate from workflow state
`holdsExposure(record)` decides what counts against the per-session and per-day limits:
- every live or confirmed state;
- **abandoned claims** (`SIGNING_ABANDONED`: a signature may exist);
- **any rejected record whose signed bytes exist**, because a rejection by a provider or facilitator does not destroy bytes that remain valid until `lastValid`.

Exposure is released only by evidence:
- a definitive signing failure;
- `reauthorize` (the signer guarantees no signature exists);
- `void_expired` (the chain is past `lastValid`, and the transaction is absent).

Before this change, an abandoned 0.08 payment stopped counting, so a further 0.05 fit under a 0.10 session cap. It is now refused (`OVER_SESSION_LIMIT`).

**Gate A1.2 (UTC boundaries and sessions).** These are four separate quantities:
- **daily spending** (authorizations decided on the current UTC day);
- **outstanding exposure** (`isOutstanding`: held exposure that is not confirmed — unresolved claims, unknown, signed, submitted, abandoned, or signed-then-rejected);
- **confirmed spending** (history);
- **refund liabilities** (Composite Provider, Task 008.1).

The daily check counts today's authorizations **plus all outstanding exposure, whatever day or session it came from**. A payment left unknown at 23:59 UTC still blocks the budget at 00:01, in a new session. Confirmed spending counts only on its own day. The per-session limit remains per session by definition.

**Open:** a signed-then-rejected record has no evidence path that releases its exposure yet. It stays counted. This is conservative.

### A4. Test stability
- The earlier unexplained run (31 failures right after `npm ci`, output not kept) **could not be reproduced**.
- During this closeout, one run failed with `ENOSPC: no space left on device` in an unrelated suite (`secrets-store`). At that time:
  - the disk had less than 2 GiB free;
  - `$TMPDIR` held 10,160 leaked `payg-*` test directories (1.5 GB), because the test helpers never removed their temp dirs.
- Fix: both helpers now register their temp dirs and remove them when the test process exits. After that, three consecutive full runs passed and left 0 leftover dirs. Logs, with node version, OS and free space, are kept locally.
- **Hypothesis, not proven:** the original 31-failure run had the same cause (disk exhaustion). It stays **unresolved**.
- Ad-hoc runs with default parallel test files (no `--test-concurrency=1`) are also not equivalent to CI and should not be used for stability judgements.

## 6f. Encrypted-keystore TestNet signer, offline (Task 005.5, Gate A2)
Status: **implemented and verified offline only** (ephemeral keys, mock transport, mock indexer). Nothing has been run against TestNet; the live procedure is `docs/operations/testnet-live-procedure.md` (NOT EXECUTED, Gate E1).

Modules (`apps/rental-mcp/src/payments/`):

| Module | File | Responsibility | Trust |
|---|---|---|---|
| 1 Keystore | `keystore.ts` | Versioned JSON (`payg-algorand-keystore` v1). scrypt (N = 2^17 default, accepted 2^15–2^20, r = 8, p = 1, dkLen 32, 16-byte salt) + AES-256-GCM (12-byte IV, 16-byte tag). AAD = canonical JSON of every header field (network, genesis, address, KDF params, salt, IV). After decryption the seed must derive the stored address. Exclusive create, mode 0600, fsync; read refuses non-regular files, other owners and any group/other bit. TestNet only; MainNet genesis refused | node:crypto primitives only; no custom crypto |
| 2 Unlock | `unlock.ts` | `unlockKeystore(path, passphrase)` → `UnlockedKey` (process-local, seed in one unpooled Buffer, `lock()` zeroizes). Passphrase only from a no-echo TTY prompt or an operator-opened file descriptor; there is **no** env-var, argv or config path. The passphrase buffer is zeroized after the KDF | operator action |
| 3 Backend | `keystore-backend.ts` | `KeystoreSigningBackend` implements the existing `SigningBackend`, used only behind `GuardedSigner`. Before touching the key (refusals are `DefinitiveSigningFailure`): unlocked; intent network TestNet and payer = key address; canonical decode; genesis TestNet (MainNet refused explicitly); sender = key address; no rekey; txId = requested. After signing it verifies its own Ed25519 signature; a failed self-check is an ambiguous plain `Error` (claim kept). Its `SignerAudit` is process-local, so it answers `signature_exists` or `unknown`, never `no_signature` | key holder |
| 4 Submission | `provider-submitter.ts` | `X402ProviderSubmitter` implements `PaymentSubmitter` over an injected `ProviderTransport`. Payload: x402 v2 `{ x402Version: 2, accepted, payload: { paymentGroup, paymentIndex } }` in the Phase 0 group shape (fee payer unsigned, axfer signed, index 1). Before each delivery: the journal must hold the record in `submitted` with byte-identical signature, txId and group (persisted first), and `checkSignedPayment` against the journaled plan + `submissionGroup` + intent hash must pass (verified first); otherwise `SubmissionRefused` and the transport is not called. Only a settled answer for the same txId is `confirmed`; only a definitive provider refusal is `rejected`; everything else is `pending`. No HTTP transport is implemented | untrusted provider |
| 5 Evidence | `live-evidence.ts` | `IndexerChainEvidence` implements `ChainEvidence` over an injected `IndexerSearchClient`: one search by txid with `min-round = firstValid`, `max-round = lastValid`, reporting `current-round` from the same response and the searched bounds exactly as queried. Throws (incl. 404) → unknown; malformed or inconsistent results → unknown; no wall clock. `askChain` classifies (Gate A1.1). MainNet / non-TestNet clients refused at construction. No real client is wired | untrusted indexer |
| 6 CLI | `src/cli/keystore-create.ts` | Generates a fresh key (`randomBytes(32)`), writes the keystore, prints only `{address, network}`. Refuses to overwrite and refuses passphrases on argv | operator |

**Limitations.** JavaScript cannot guarantee zeroization (V8 copies, the per-signature `KeyObject` cannot be wiped, TTY buffers). The key lives in the MCP server process: a same-user attacker who can read process memory can extract it; a separate signer process or HSM is future work. The keystore protects the key at rest only as well as the passphrase. scrypt parameters are taken from the file within the accepted range (a writer of the file could lower N to the 2^15 floor, but such a writer can also replace the file). There is no raw-signing MCP tool, no automatic re-sign and no fallback signer.

### Gate A2 closeout (owner review of PR #8, 2026-12-19)
The owner approved the encrypted keystore for the MVP and accepted the documented JavaScript memory limitations (no HSM or daemon). Closeout checklist; each item maps to a test in `apps/rental-mcp/test/testnet-signer.test.ts`:

| Item | Result | Evidence |
|---|---|---|
| AEAD + scrypt parameters | AES-256-GCM; scrypt N = 2^17 default (OWASP interactive guidance, ≈128 MiB, < 1 s, once per session). **Floor raised to 2^15** for every keystore (the earlier 2^14 test floor is gone; tests use 2^15); r = 8, p = 1 fixed; ceiling 2^20 | "scrypt floor is 2^15" |
| Unique salt and nonce | 16-byte salt and 12-byte IV from `randomBytes` per keystore | "two keystores from the same key and passphrase differ" |
| Safe file creation / permissions | `O_CREAT\|O_EXCL\|O_NOFOLLOW`, 0600, fsync; read refuses symlinks, other owners, group/other bits | "permissions", "does not follow symlinks" |
| Malformed parameters | non-integer / negative / string N, huge or zero r/p, dkLen, names, wrong salt/IV/tag/ciphertext lengths, non-base64 or non-canonical base64, bad address checksum, missing fields, wrong network → refused before decryption | "malformed parameters are rejected" |
| Explicit operator unlock only | TTY or operator fd; no env/argv (source scan) | "passphrase never accepted from the environment", CLI argv test |
| No secrets in logs / CLI / MCP | log, error, CLI output scans; MCP server/main/config import nothing from the keystore and register no signing/key/unlock/pay tool | secret scans; "no MCP tool … exposes" |
| TestNet-only | keystore, backend, evidence adapter refuse MainNet | "MainNet …" tests |
| Payer identity + address checksum | **New:** `checkIntentAddresses` validates payer, recipient and fee payer (SHA-512/256 checksum **and** canonical re-encoding, refusing stray padding bits) in `buildPaymentGroup` (before authorization) and `validatePaymentGroup` (in `GuardedSigner`, before signing); the keystore backend re-checks and requires payer = key address | "addresses with a bad checksum are refused" |
| No automatic re-sign | ambiguous submissions recover with the same bytes; one signature | "ambiguous submission keeps state" |
| Signed bytes persisted before submission | adapter refuses unless the journal holds `submitted` + identical bytes | "persist-before-submit" tests |

Fixed during closeout: (1) scrypt floor 2^14 → 2^15; (2) a non-canonical address (valid checksum but non-zero padding bits in the last character) could pass the old intent check; it is now refused.

## 6g. Live network adapters, offline verified (Task 005.7, Gate A4)

All in `apps/rental-mcp/src/payments/live/`; assembled only by `createLiveAdapters({ live: true, network: TestNet, algodUrl, indexerUrl, facilitatorUrl, providerUrls, timeoutMs, ... })`. Nothing selects them by default. Every URL and timeout is explicit (no public-endpoint default); https only (http only on loopback, for local mocks); redirects refused.

| Component | Behaviour |
|---|---|
| `AlgodChainParamsSource` | `GET /versions`, `/v2/transactions/params`, `/v2/blocks/{last-round}`; genesis hash **and** id must be TestNet on all three (MainNet refused by name); anchor = chain round + that block's timestamp; firstValid/lastValid from rounds; min-fee ∈ [1000, 5000], fee-per-byte ≤ cap; stale anchor, timeout, non-200, malformed → refusal (`ChainParamsError`), never a default view. |
| `HttpProviderTransport` | `POST /rentals/{id}/activate` with `PAYMENT-SIGNATURE` (= @x402/core encoding) and `X-Renter-Key`; provider allow-list; header computed once per txId and resent byte-identically; a different payload for a known txId is refused. 200+same txId+confirmed → settled; 202/other txId/timeout/redirect → pending; any error status → refusal **non-definitive** (bytes were disclosed; only chain evidence after lastValid may close the payment). |
| `HttpIndexerSearchClient` | Identity per search (`/health` healthy + `/v2/blocks/{round}` TestNet genesis); `GET /v2/transactions?txid&min-round&max-round`; current-round from the same response; 404/5xx/timeout/next-token (partial)/wrong network → throw → `unknown`. Lagging indexer → absent_window_open (A1.1 unchanged). |
| `HttpFacilitatorAdapter` | Same wire format as @x402/core `HTTPFacilitatorClient` (verified by test); settle once, never retried; settled only for `success` + the expected txId; otherwise `unknown`. |
| `UsdcAccountReadiness` | algod `/v2/accounts/{addr}` after the TestNet identity check: funded, ALGO ≥ min-balance + reserve, opted in to 10458941, not frozen, USDC ≥ needed; doubt → `unknown`. |
| `buildUsdcOptIn` / `validateUsdcOptIn` | Standalone reference builder/validator. **Not on any signing path since PR #10** (see "Opt-in through GuardedSigner" below). |
| `cli/usdc-optin.ts` | Operator entry point for the opt-in. Refuses (exit 2, before any file or network access) without `--i-have-gate-e1-approval` and all of `--keystore --confirm-address --algod --timeout-ms --journal-home`. Since PR #10 it only wires `runUsdcOptIn` (below); it never calls `signMessage`. |

### Opt-in through GuardedSigner (PR #10, findings A4-P2-1 / A4-P2-2, 2026-12-20)

Owner decision: all signing goes through the existing `GuardedSigner`. The opt-in is therefore modelled as a payment-journal intent and driven by the ordinary `PaymentCoordinator`:

`asset_optin` intent → policy (`assetOptIn` branch) → journal (authorization + signingClaim + plan/txId, one locked update) → `GuardedSigner` → `KeystoreSigningBackend` → journal (signed bytes) → `AlgodOptInSubmitter` (POST the same bytes) → chain evidence (algod pending lookup, `confirmed-round`).

- **Model extension (smallest safe):** `PaymentIntent.purpose` ∈ {`rental_activation`, `asset_optin`}. The schema requires, for `asset_optin`: amount exactly `"0"`, recipient = payer, no fee payer, `providerUrl = urn:payg:asset-optin:v1`, `rentalId = asset-optin`. A `rental_activation` amount must still be > 0. Intents of existing payments hash exactly as before.
- **Policy branch:** optional `SpendingPolicy.assetOptIn {network, asaId, maxFee}`. Absent → `OPTIN_NOT_ALLOWED`. The branch allows only a 0-amount self transfer of that one asset on an allowed network with the asset in `allowedAssets`; payment allow-lists and spend limits are neither consulted nor able to widen it. Existing policies (no `assetOptIn`) hash exactly as before. The runner uses `optInOnlyPolicy()` (all payment limits 0, empty provider/recipient lists).
- **Byte validator `validateOptInPlan`** (at build time and in `GuardedSigner` immediately before the backend): one ungrouped canonical transaction; type axfer; TestNet genesis hash `SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=` and id `testnet-v1.0` (MainNet refused explicitly); sender = receiver = the account; asset 10458941; amount 0; no closeRemainderTo / assetSender / rekeyTo; fee ≤ `policy.assetOptIn.maxFee` (and ≤ 5000); lease = H(intent); fixed note; firstValid/lastValid within the intent expiry bound (same round rule as §6d); txId = the plan txId, which is journaled with the authorization. `buildPaymentGroup`/`validatePaymentGroup` refuse an opt-in intent and the opt-in builder refuses a payment intent (`TXN_WRONG_TYPE`).
- **Journal and recovery:** paymentId `optin-10458941-<account>-<attempt>` is deterministic, so a re-run (also after a restart) finds the record: signed/submitted/unknown → `recover()` (lookup, then resubmit the **same** bytes); a held or `outcome_unknown` claim → `SIGNING_CLAIM_UNRESOLVED` (owner resolution, §6a.2); confirmed → reported, nothing sent. A new attempt number is used only if every earlier attempt is rejected **and** holds no exposure (`holdsExposure`).
- **Key lifecycle:** `lockingKeystoreBackend(key)` zeroizes the key right after its single `KeystoreSigningBackend.sign` call; the CLI also locks it in `finally`.
- **Submitter:** `AlgodOptInSubmitter` never returns `rejected`; any doubt is `pending` → `unknown` → recovery.
- Tests: `apps/rental-mcp/test/optin-guarded.test.ts` (15) plus the mock-algod end-to-end in `live-adapters.test.ts`.

TestNet genesis hash corrected to `SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=` (equal to @x402/avm `ALGORAND_TESTNET_GENESIS_HASH`, asserted by test). Status: **VERIFIED_OFFLINE**; live use requires Gate E1.

## 6h. Runtime payment modes (Task 010.1, Gate D1)
This section describes how the MCP process wires the payment core. The core itself (§1–§6g: coordinator, journal, `GuardedSigner`, policy, validators, recovery) is unchanged; `git diff` of `apps/rental-mcp/src/payments/` against `main` is empty for this task.

| `PAYG_PAYMENT_MODE` | Behaviour |
|---|---|
| missing / empty | startup refused: `PAYMENT_MODE_REQUIRED`, exit 2. There is no default. |
| anything but `mock`/`live` | startup refused: `PAYMENT_MODE_INVALID`, exit 2. |
| `live` | without `PAYG_LIVE_ACK` equal to the Gate E1 ack: startup refused, `LIVE_MODE_NOT_AUTHORIZED`, exit 4. With it: the TestNet live runtime of §6h (wired and tested offline only; not executed, Gate E1 not approved). |
| `mock` | the mode used by every demo (below). |

Mock mode (`apps/rental-mcp/src/runtime/`):
- **Signing:** `EphemeralMockSigningBackend`: an Ed25519 key of 32 random bytes generated in memory at process start. It is never written to disk, never read from the environment or argv, never exported and never funded. The payer is that key's address; `PAYG_PAYER_ADDRESS` is refused (`PAYER_ADDRESS_NOT_ALLOWED`). Every payment still runs `PaymentCoordinator → PaymentAuthority → GuardedSigner` (policy re-check, authorization, plan binding, Ed25519 verification) `→ X402ProviderSubmitter`.
- **Chain parameters:** `MockChainParams` computes the view locally (TestNet genesis as the identifier the provider pins, anchor round at the current time). No algod.
- **Policy and journal:** `<PAYG_MCP_HOME>/policy.json` (owner-written, never created by the MCP; missing → every payment denied with `POLICY_MISSING`, shown to the agent since Task 011.0; `npm run demo:up` writes a DEMO/MOCK one for its own customer home) and `<PAYG_MCP_HOME>/payments.json`, the same files and rules as §4–§5.
- **Recovery:** before the server accepts calls, pending reservations are resent and `PaymentCoordinator.recoverAll()` resolves `signed`/`submitted`/`unknown` payments with their original bytes or txId. It never signs.
- **Network:** the provider and device URLs must be loopback (`PROVIDER_NOT_LOOPBACK`, `DEVICE_NOT_LOOPBACK`). In addition, a process-wide guard wraps `fetch` and `net.Socket#connect` and refuses any non-loopback destination before a socket is opened (`MOCK_NETWORK_REFUSED`, logged as `network.refused`).
- **Audit:** every signature is logged as `mock_signer.signed {paymentId, txId}` (no bytes). `npm run mcp:journal` (with `PAYG_MCP_HOME` and `PAYG_PROVIDER_URL`) prints each payment's public status and state history, never signed bytes.
- **Limitation:** the key is per process. A reservation made before an MCP restart declares the old payer; activating it from the new process is refused by the intent binding check before anything is signed. Payments already signed are recovered normally (same bytes).

Provider side: `rental-server` and the composite entry point require `FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL` explicitly. There are no defaults, and each must be loopback (`<NAME>_REQUIRED`, `<NAME>_NOT_LOOPBACK`, exit 2). `PROVIDER_LIVE_SETTLEMENT` is refused with `LIVE_MODE_NOT_AUTHORIZED`. Provider, device and composite processes listen on `127.0.0.1` by default; a non-loopback `BIND_HOST` is refused (`BIND_HOST_NOT_LOOPBACK`). In the MCP's secrets store, every reservation must carry the store's `agentRef` and provider URL. Otherwise the store is refused at startup (exit 3), before any tool is served. The loopback mock facilitator (`npm run start:mock-facilitator`, 127.0.0.1 only) serves `/supported`, `/verify` and `/settle`, plus the algod/indexer reads the provider needs. It verifies each payment for real (canonical single-sig axfer, pinned genesis, valid Ed25519 signature by the sender, exact payTo/asset/amount), settles idempotently per txId into an in-memory mock ledger with sequential (simulated) rounds, which providers never present as chain rounds (§6h.1), and optionally appends every decision to `MOCK_FACILITATOR_EVIDENCE` (JSONL). `GET /_mock/evidence` returns the ledger and call log.

### 6h.1 Evidence vocabulary per mode (Task 011.0)
One evidence vocabulary per mode. It is applied the same way in MCP tool results, the provider HTTP API (`GET /rentals/:id`, primitive and composite), `npm run mcp:journal` and the D2 transcripts (`docs/demo/d2-run-*.json`).

| Mode | Status | Evidence that may be shown | Never shown |
|---|---|---|---|
| `MOCK` | the only enabled mode | a mock settlement id (`txId` of the mock ledger, repeated as `mock.settlementId`), `mock.signing: "simulated"`, `mock.confirmation: "simulated_confirmed"` (or `simulated_<status>`), `evidenceSource: "mock"` | an explorer URL (`explorerUrl` is always `null`), a block/round number (`confirmedRound` is always `null`; the mock ledger's simulated round is not recorded), `evidenceSource: "chain"`, `chainVerifiedAt` |
| `TESTNET` | reserved; refused until Gate E1 | real txId, real confirmed round, explorer link, `evidenceSource: "chain"` | — |
| `MAINNET` | reserved; refused until Gate E1 | real txId, mainnet confirmation and reconciliation | — |

- **Mode marker.** Every application-generated MCP tool result (success, `ToolError` and `INTERNAL`, built by `server.ts` `respond()`, in both `structuredContent` and the text content) carries `"mode": "MOCK"`, taken from `PAYG_PAYMENT_MODE`. **Limitation:** errors the MCP SDK generates itself, before or outside our handlers (input-schema validation, unknown or disabled tool, JSON-RPC protocol errors), are returned unchanged by the SDK and carry **no** mode marker. They never contain payment or settlement status; no SDK internals are patched. Provider and composite rental views carry `mode`; `mcp:journal` prints `mode` and, per payment, a `settlement` label (`apps/rental-mcp/src/cli/settlement-label.ts`): `mock` only for a `confirmed` payment signed by the mock signer whose outcome is `CONFIRMED` with provider evidence; `mock_pending` for `signed`/`submitted`/`unknown`; `none` for unsigned or `rejected`; `unlabeled` for anything else (other signers, confirmed without provider evidence), never upgraded and never shown as chain evidence; transcripts carry `"mode": "MOCK"`. The MCP server `instructions` state that payments are simulated in MOCK mode.
- **Provider settlement mode.** `createProviderInstance` takes an explicit `settlementMode`; there is no default. It is derived from `settlementEndpoints()` (loopback `FACILITATOR_URL`/`ALGOD_URL`/`INDEXER_URL`, `PROVIDER_LIVE_SETTLEMENT` refused) for `rental-server`, and from `settlement.mode` (literal `"mock"`) in the composite config. `"testnet"` and `"mainnet"` are refused with `LIVE_MODE_NOT_AUTHORIZED`. `RentalService` keeps the chain vocabulary for them, so the path exists but cannot be wired.
- **Mock confirmation.** The provider still looks the transaction up in the (mock) ledger and checks every field before it confirms; only the label changes. The row is stored with `evidence_source = 'mock'` and `confirmed_round = NULL`.
- **DB migration v3** (`apps/rental-server/src/db.ts`): the `evidence_source` CHECK is widened to `('facilitator','chain','mock')`. SQLite cannot alter a CHECK, so `payment_events` is rebuilt in one `BEGIN IMMEDIATE` transaction: every row is copied with its rowid, labels are not rewritten, and both partial unique indexes are recreated. A row labelled `chain` before 011.0 is shown by a MOCK provider as `evidenceSource: "legacy_unlabeled"`, without round or link.
- **Composite refunds.** `refund.evidenceSource` is `"mock"` only when the refund status is `refunded` (REFUNDED with the `refund_customer` obligation closed by the same verified txId); a sent-but-unverified (`submitted`) or owed refund has `null` and `mock.confirmation` `simulated_pending`/`none`. `confirmedRound` and `explorerUrl` are always `null`.
- **Provider pending/failed payments** have `evidenceSource: null` and `mock.confirmation: "simulated_<status>"` (`simulated_unknown`, `simulated_failed`, …); only `confirmed`/`refund_due`/`refunded` rows say `simulated_confirmed`.
- **Defence in depth.** In MOCK mode the MCP refuses (`EVIDENCE_MODE_MISMATCH`) to relay a provider view that reports another mode, `evidenceSource: "chain"`, a round or an explorer URL.
- **Policy refusals.** When the coordinator rejects a payment with `POLICY_DENIED`, `activate_rental` reads the decision the journal already recorded and adds `details.policyViolations` (only the known `PolicyViolation` codes, e.g. `POLICY_MISSING`, `OVER_PER_TX_LIMIT`), and names them in the message. Policy contents, limits and paths are not shown. The payment core (`apps/rental-mcp/src/payments/`) is unchanged.

## 7. Future MCP integration (superseded: see §6h and `server.ts`)
A future `activate_rental({rentalId, paymentId})` tool, behind an explicit `pay` capability, would:
- build the intent from the stored reservation and a freshly fetched quote;
- call `PaymentCoordinator.pay`;
- return only `PaymentStatus`: paymentId, rentalId, state, amount, asaId, recipient, network, txId and reason.

It would never accept or return transaction bytes, keys or authorizations. Approval UX (`APPROVAL_REQUIRED` above an auto-approve limit) belongs to that step.

## 8. Security limitations
- **Signer (updated Task 005.5):** an encrypted-keystore TestNet signer, an x402 submission adapter and indexer-evidence logic now exist and are verified offline (§6f); none has been run live. The bullet below describes the pre-005.5 state.
- **No production signer (historical).** Since 005.4 the transactions are real SDK-encoded Algorand transactions, but the mock backend's "signature" is an HMAC, not Ed25519: it would never verify on chain, and no key exists. The submitter adapter to the provider does not exist yet. A production `ChainParamsSource` (algod) does not exist either.
- **Trusted chain anchor.** `lastValid` is bounded from the anchor (round and block time). A chain source that reports a round **higher** than the real one could stretch validity. Production should cross-check the anchor (two algod sources, or the block header's timestamp). A network stall longer than `MAX_ROUND_SEC` per round also extends wall-clock validity. Since Task 005.4.1 this affects only *planning*; voiding requires chain-round evidence (§6e A1).
- **Signature not verified.** `checkSignedPayment` checks the structure and byte identity, not Ed25519 validity (mock signatures). A production guard should verify the signature against `intent.payer`.
- **Signed bytes on disk.** `payments.json` is permission-restricted, not encrypted; signed but unsubmitted bytes are sensitive (anyone who reads them could submit them).
- **Authorizations are lost on restart.** They are in-memory by design, so re-authorization uses the policy current at restart time.
- **Same-user processes.** The policy file is protected only by OS permissions; a process running as the same user can edit it. An owner-controlled signer (separate process, HSM) is the place for hard limits.
- **Day boundary.** The daily window is UTC calendar days, not a rolling 24 h.

## 6h. TestNet vertical-slice wiring (Task 014A, Phase A — offline only)
Status: **wired and verified offline only.** The payment core above is unchanged. `PAYG_PAYMENT_MODE=live` builds `createLivePaymentRuntime` (`apps/rental-mcp/src/runtime/live-runtime.ts`): `KeystoreSigningBackend` (operator-unlocked over an fd/FIFO channel) behind `GuardedSigner`, `AlgodChainParamsSource` as `chain`, `IndexerChainEvidence` as `chainEvidence`, the backend as `signerAudit`. Live mode requires the Gate E1 ack (`packages/rental-domain/src/gate-e1.ts`), bound to the SHA-256 of `docs/operations/testnet-live-procedure.md`. A customer payment is labelled `testnet` only when the provider confirmed it from the chain **and** the reader independently found the txId on the TestNet indexer. Known limit: the keystore backend's audit is in-process, so a claim left by a crash needs owner resolution (§6a.2) after a restart. Gate E1 is not authorized; nothing has run against TestNet.
