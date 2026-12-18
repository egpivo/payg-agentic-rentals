# Payment Authorization & Signing Foundation (Task 005.3)

Status: **foundation implemented with mocks; awaiting owner review.** No production signer exists, no MCP payment tool is exposed, and nothing here signs a real transaction or talks to a network.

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
                                                            ▼
                                                  GuardedSigner ──► SigningBackend (injected; mock only)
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
  - the policy's static rules still pass.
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

## 6a.2 Owner resolution (Task 005.3.3)
`PaymentCoordinator.resolveSigningClaim(paymentId, ClaimResolution)` is an owner-only API. It is not an MCP tool and is never called automatically. `pay()` and `recover()` can never bypass an unresolved claim.

**Input**
- `ownerConfirmsNoSignatureExists: true`, exactly;
- `evidence`: a reference of at least 8 characters, recorded in history and in the outcome;
- `disposition`: `"abandon"` or `"reauthorize"`;
- `remoteSignerConfirmedStopped: true`, for claims held on another host only.

**Checks, all inside ONE locked journal update**, so concurrent resolvers in any process serialize:

| Condition | Result |
|---|---|
| Missing or incorrect confirmation, evidence or disposition | `RESOLUTION_NOT_CONFIRMED`; nothing changes |
| No claimed, unsigned payment (already resolved, signed or terminal) | `NO_UNRESOLVED_CLAIM`; this is what losing concurrent resolvers get |
| Same host, recorded PID alive (or this process is still inside its signing flight) | `CLAIM_OWNER_ALIVE`; remote evidence does not override this. A reused PID also refuses: fail closed, so the owner waits |
| Other host without `remoteSignerConfirmedStopped` | `REMOTE_EVIDENCE_REQUIRED`. Liveness on another host is **never inferred** |
| Otherwise, `abandon` | `rejected` (`SIGNING_ABANDONED`); this paymentId is never signed again |
| Otherwise, `reauthorize` | `authorized` with **no claim and no authorization**. The next `pay()` takes a fresh authorization (current policy, spend limits re-evaluated) and a new claim at the linearization point, then signs once |

**Evidence the owner must have before confirming**, at least one of:
- **Signer side:** the signing service's or HSM's audit log shows no completed signature for this payment's intent hash or txId, and the signer instance has been stopped or revoked so it cannot complete one later.
- **Chain side:** no transaction from the payer to the recipient for this amount and asset exists in the validity window; and, for `reauthorize`, the old window (`lastValid`) has passed, or no signature exists at all.
- **Cross-host claims additionally:** the remote host or process holding the claim is confirmed stopped (`remoteSignerConfirmedStopped`). This code cannot verify that; it relies on the owner's statement.

**Limitation.** All of this is the owner's attestation. With `outcome_unknown`, a signature **may** exist; if one later surfaces after `reauthorize`, two payments could both be valid. Prefer `abandon` unless the signer's audit log proves that no signature exists.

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

## 7. Future MCP integration (not implemented)
A future `activate_rental({rentalId, paymentId})` tool, behind an explicit `pay` capability, would:
- build the intent from the stored reservation and a freshly fetched quote;
- call `PaymentCoordinator.pay`;
- return only `PaymentStatus`: paymentId, rentalId, state, amount, asaId, recipient, network, txId and reason.

It would never accept or return transaction bytes, keys or authorizations. Approval UX (`APPROVAL_REQUIRED` above an auto-approve limit) belongs to that step.

## 8. Security limitations
- **No production signer.** The mock backend produces no Algorand transaction, and the submitter adapter to the provider does not exist yet.
- **Signed bytes on disk.** `payments.json` is permission-restricted, not encrypted; signed but unsubmitted bytes are sensitive (anyone who reads them could submit them).
- **Authorizations are lost on restart.** They are in-memory by design, so re-authorization uses the policy current at restart time.
- **Same-user processes.** The policy file is protected only by OS permissions; a process running as the same user can edit it. An owner-controlled signer (separate process, HSM) is the place for hard limits.
- **Day boundary.** The daily window is UTC calendar days, not a rolling 24 h.
