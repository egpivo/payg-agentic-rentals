# Phase 0 Results — x402 on Algorand TestNet (2026-12-17)

Status: **approved by the owner.** Spike code lives outside this repo (scratch `payg-phase0-spike`, not committed). Pinned: `@x402/core|hono|avm|fetch@2.34.0`, `hono@4.13.x` (`@x402/hono@2.34.0` peer range is `>=4.13.7 <5`). Facilitator: `https://facilitator.goplausible.xyz`. Accounts: three locally generated TestNet accounts (provider, agent A, agent B), keys outside the repo.

## 1. Confirmed transactions (TestNet only)
| | Transfer 1 — middleware (upfront + `onBeforeSettle`) | Transfer 2 — manual facilitator settlement |
|---|---|---|
| txId | [`C6E4NKYITYWFA4L7EK5W5BC24QHSOTMD5Z6SNADXERFI7LKIWQIQ`](https://lora.algokit.io/testnet/transaction/C6E4NKYITYWFA4L7EK5W5BC24QHSOTMD5Z6SNADXERFI7LKIWQIQ) | [`BUXIT55L6ZELB3MSWW6N5I6S7POXSYE7J2FTZDMGDWOXL27EHS3A`](https://lora.algokit.io/testnet/transaction/BUXIT55L6ZELB3MSWW6N5I6S7POXSYE7J2FTZDMGDWOXL27EHS3A) |
| Confirmed round | 70301768 | 70301773 |
| Transfer | 0.01 USDC (`10000`, ASA 10458941), agent A `HTH6PFUL…4ZPA` → provider `SPULDWNZ…SNQ4` | same |
| Group | `[pay (fee payer), axfer (agent A)]` | same |
| Agent A `axfer` fee | **0** | **0** |
| Actual fee payer | `ZMFK2OI7ZBD2U27ISERZC4S6LKM6WMFJPZQ4MYNJDZ2VNBNMBA67RA22AA` (GoPlausible), fee 2000 µALGO covering the group | same |

Verified on-chain via the TestNet indexer, not inferred from the facilitator's `/supported` response. Agent A's ALGO balance was unchanged by both payments. **Fee sponsorship: verified** for this facilitator on TestNet on this date; it is a facilitator policy and can change.

## 2. Observed latency — two individual measurements, NOT a benchmark
| Step | T1 | T2 |
|---|---|---|
| Facilitator `verify` | 339 ms | 209 ms |
| Facilitator `settle` (submit + wait for confirmation) | 4269 ms | 5725 ms |
| …settle start → block timestamp | ≈1.3 s | ≈2.2 s |
| …block timestamp → settle returned | ≈3.0 s | ≈3.5 s |
| Total client HTTP (402 → sign → paid request) | 5027 ms | 6251 ms |

n = 1 per route, one network location, one time of day. Block timestamps have 1 s granularity, so the sub-splits are approximate. Use "about 5–6 s end to end in our TestNet runs", never a guaranteed figure.

## 3. Execution order observed
- **Middleware (T1):** `onBeforeVerify` → `onBeforeSettle` → explicit facilitator `verify` (inside the hook) → pre-settlement validation (→ SETTLING) → facilitator `settle` → `onAfterSettle` → route handler (→ ACTIVE).
- **Manual (T2):** facilitator `verify` → pre-settlement validation (→ SETTLING) → facilitator `settle` → activation (→ ACTIVE).
- Rejection path (mock facilitator, no network side effects): payer mismatch → settle **not** called, rental stays HELD, on both routes.

## 4. Middleware limitations (source-verified in `@x402/core@2.34.0`, confirmed by the spike)
1. `PAYMENT_FLOWS.upfront` has `verifyBeforeHandler: false`: the middleware does **not** call facilitator `/verify` in upfront mode. Our order needs an explicit verify call inside `onBeforeSettle`.
2. A hook abort is always returned as **402**; domain errors (`HOLD_EXPIRED` 410, `PAYER_MISMATCH` / `RENEWAL_PAYMENT_EXISTS` 409, `SETTLING` 202) cannot be expressed.
3. Hook context carries only the HTTP transport context; correlating to a rentalId requires parsing the path, and in-flight state leaks across hook callbacks (concurrency hazard).
4. The AVM `exact` scheme supports only `authorization` (default; handler runs before settle — rejected) and `upfront`.
5. Unknown-outcome handling (202 + reconciliation) would be split across `onSettleFailure` and the handler.

## 5. Decision (owner-approved)
- **Manual facilitator settlement is the primary implementation** for activation and renewal.
- The middleware upfront implementation is kept as a **reference implementation only**, not the production path.
- The lifecycle order is unchanged: verify → pre-settlement validation → settle → activate → reconcile.
- No further TestNet transactions without new owner authorization.

## 6. Implementation requirements for Phase 1
1. **Atomic txid claim before settle.** In the step-4 DB transaction, insert the payment txid into a `UNIQUE` claim (e.g. `PaymentEvent(txId)` / `Renewal.paymentTxId`) and move the target to `SETTLING`. Settle is called only by the request that won the claim.
2. **No double settlement under concurrency.** A concurrent request with the same txid (or a different txid for the same rental/renewal) loses the claim and receives the stored state (`202 SETTLING` or the final result); it never calls `settle`.
3. **Unknown stays SETTLING.** A settle timeout, transport error or 5xx leaves the record in the SETTLING family (outcome `unknown`; shown as `UNKNOWN` in the domain model). It leaves that state only through reconciliation by txid.
4. **Full x402 HTTP compatibility.** Unpaid → `402` with the `PAYMENT-REQUIRED` header (built with `@x402/core` `encodePaymentRequiredHeader`); paid → read `PAYMENT-SIGNATURE`; success → `PAYMENT-RESPONSE` header (`encodePaymentResponseHeader`). Standard `@x402/fetch` clients must work unchanged (verified in T2).
5. **Never re-sign or resend an unresolved payment.** Applies to agent and provider: an unresolved txid is reconciled; a new signature only after `lastValid` has passed and absence is confirmed on-chain.
6. **Separate traces from evidence.** Application execution traces (hook order, timings, internal state transitions) are operational logs. On-chain evidence is the confirmed txid, round, sender, receiver, amount and fee payer read from algod/indexer. `RentalView`/`get_rental` evidence is built from the latter; traces are never presented as proof.
