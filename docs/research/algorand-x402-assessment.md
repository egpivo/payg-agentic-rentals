# Algorand x402 Assessment

Status: research (Task 001). No transactions were sent and no keys were used.

Legend: **[V]** verified in source/docs · **[U]** unverified · **[Q]** open question

## 1. Sources
- Tutorial: https://dev.algorand.co/resources/x402-on-algorand/
- Overview: https://algorand.co/agentic-commerce/x402/developers
- Scheme spec: https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_algo.md
- Demo: https://github.com/algorandfoundation/x402-demo (shallow clone, HEAD as of 2026-12-16)
- Packages via `npm pack` (unpacked and read in `dist/cjs`): `@x402/core@2.34.0`, `@x402/fetch@2.34.0`, `@x402/avm@2.34.0`, `@x402/hono@2.34.0`, all published 2026-12-15. `@x402/avm` depends on `@algorandfoundation/algokit-utils@10.0.0-alpha.46` (**an alpha**) and `@x402/core ~2.34.0`.
- Hosted facilitator: https://facilitator.goplausible.xyz (`/supported` lists Algorand mainnet + testnet, `exact`, x402 v2). Its `/docs` page did not render, so its request/response schemas are not verified.
- Community package `x402-avm@0.6.1` (GoPlausible) exists. Not used.

## 2. Constants [V — `@x402/avm/dist/cjs/index.js`]
```
ALGORAND_MAINNET_CAIP2 = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k"
ALGORAND_TESTNET_CAIP2 = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe"
USDC_MAINNET_ASA_ID    = "31566704"
USDC_TESTNET_ASA_ID    = "10458941"
USDC_DECIMALS          = 6
MAX_REASONABLE_FEE_PER_TXN = 5e3 (µAlgo)
```
The tutorial page shows a testnet CAIP-2 string with the full genesis hash. The SDK and spec use the 32-character truncation. **Use the SDK constant.**

## 3. Payment lifecycle (default `authorization` flow) [V]
1. The client requests the resource. The server responds `402` with requirements (`scheme: "exact"`, `network`, `amount` in base units, `asset` = ASA id, `payTo`, `maxTimeoutSeconds`, optional `extra.feePayer`).
2. The client (`ExactAvmScheme.createPaymentPayload`, `exact/client/index.js`) builds a group: an optional 0-ALGO fee-payer `pay` (unsigned, sender = facilitator) and an `axfer` client → `payTo`, with the note `x402-payment-v2-<Date.now()>`. It signs only its own transaction and sends `PAYMENT-SIGNATURE` with `{paymentGroup[], paymentIndex}`.
3. The server calls facilitator `verify`, which checks version, scheme, network, group size ≤ 16, paymentIndex, and that the facilitator is not transferring funds. It checks that `paymentGroup[paymentIndex]` is an `axfer` with exact `amount`, `receiver == payTo` and `assetId == asset`, and that it is signed. Fee-payer transactions must have no close/rekey/amount and a capped fee. It then **simulates the whole group** on algod (`exact/facilitator/index.js` `verify`, `verifyPaymentTransaction`, `simulateTransactionGroup`).
4. **The route handler runs** (`@x402/hono` `case "payment-verified": await next()`).
5. If the handler status is `< 400`, the middleware calls `processSettlement`. Facilitator `settle` re-verifies, signs the fee-payer transaction, submits the group, and `waitForConfirmation(txId, …, 10 rounds)`. It returns `PAYMENT-RESPONSE {success, transaction: paymentTxId, payer, network}`.
6. If the handler throws or returns `>= 400`, settlement is **cancelled** (`cancellationDispatcher.cancel`), so the payment is never submitted.

`@x402/core` also defines **payment flows** (`server/index.js` `PAYMENT_FLOWS`): `authorization` (verify → handler → settle; default), `upfront` (settle before the handler), and `escrow` (settle before and after). There are also `beforeVerify / afterVerify / beforeSettle / afterSettle / onSettleFailure / onVerifiedPaymentCanceled` hooks. [V for existence; the configuration API for choosing a flow on a route is **[U]** and must be confirmed in Phase 0.]

## 4. Answers to the ten questions

| # | Question | Finding |
|---|---|---|
| 1 | How is a 402 issued? | Middleware (`@x402/hono` / `@x402/express`) with route config `{accepts: [{scheme, price, network, payTo, extra}]}` returns 402 and the requirements header. [V demo `x402-examples/server/hono/index.ts`] |
| 2 | How does the agent satisfy it? | `wrapFetchWithPayment(fetch, client)` with `client.register(ALGORAND_TESTNET_CAIP2, new ExactAvmScheme(signer))` retries with `PAYMENT-SIGNATURE`. [V tutorial + client source] |
| 3 | How does the facilitator verify? | Structural checks plus **algod simulate** of the full group; settle = submit + wait up to 10 rounds. [V] |
| 4 | How is USDC represented? | ASA transfer (`axfer`) of ASA 10458941 (testnet) / 31566704 (mainnet), 6 decimals. The receiver must be opted in to the ASA. [V] |
| 5 | How is proof tied to the rental? | **Not natively.** The client's note is fixed by the SDK (`x402-payment-v2-<ts>`) and carries no server nonce. Binding must come from (a) the **resource URL** (put the `reservationId` in the path; the URL is part of the 402 requirements) and (b) **server-side storage of `paymentTxId` → reservation**. [V note format; binding scheme = proposal] |
| 6 | Can payment and rental be atomic? | **Not in the standard flow.** The default group contains only fee-payer + `axfer`, and the rental write happens off-chain or in a separate transaction. *Possible but unverified:* facilitator `decodeTransactionGroup` accepts any **client-signed** transaction of any type in the group and simulates the whole group, so a group of `[feePayer, axfer, appl(rent)]` might pass verify and settle atomically. However, the stock client does not build it, the facilitator would sponsor fees for an app call it does not understand (and may refuse), and the hosted facilitator's policy is unknown. **Treat as [U].** |
| 7 | Concurrent requests? | Nothing in x402 serializes them. Two agents can both pass `verify` for the same resource. The rental system must serialize (reservation lock). |
| 8 | Replay / duplicate settlement? | The reference facilitator keeps **no replay cache** (no Set/Map of used transactions in `exact/facilitator`). Replay protection comes from **Algorand itself**: an identical transaction (same txid) cannot be confirmed twice, and every transaction has `firstValid/lastValid` (≤ 1000 rounds). Resubmitting the same `PAYMENT-SIGNATURE` makes settle fail on submit. **But** a replayed header can still pass `verify` (simulate) *before* the original confirms, so an `authorization`-flow handler could run twice. The server must deduplicate by `paymentTxId`. [V code; Algorand duplicate-txid rule per protocol docs] |
| 9 | Paid, but the rental transition failed? | In the `authorization` flow, a handler failure cancels settlement, so no money moves. That is good. The dangerous case is the reverse: **handler granted, settlement failed** (confirmation timeout, insufficient balance by then, or the facilitator is down). `ErrConfirmationFailed` returns `transaction: paymentTxId` with an unknown outcome, so it needs reconciliation by txid lookup on an indexer or algod. |
| 10 | Expiry, renewal, cancellation, refunds | **Not covered** by x402 or the AVM scheme. There is no refund primitive and `exact` is one-way. Refunds are separate provider-signed `axfer`s, and the policy is ours to define. |

## 5. Constraints relevant to design
- `exact` = exact amount, a single payee (`payTo`), a single asset per requirement. Multi-provider splits need either several requirements and payments or an on-chain splitter as `payTo` (an app account must be opted in to USDC).
- Algorand finality is immediate once a transaction is included in a block (no forks), so a confirmed payment is final. [spec]
- Groups: ≤ 16 top-level transactions, ≤ 256 inner transactions. [spec]
- `maxTimeoutSeconds` (60 in examples). Normative enforcement is **[U]**. Practically, payment validity is bounded by the transaction's `lastValid`, which the composer derives from suggested params.
- AVM app state: global state ≤ 64 key-value pairs, local state ≤ 16, and **box storage** for per-resource records (box MBR is paid in ALGO by the app account). The box/MBR numbers are from Algorand docs and must be re-confirmed in Phase 0 **[U]**. A per-resource box `rental:<id>` → `(renter, until, paymentTxId)` fits the MVP.
- Block time is roughly 2.8–3.3 s. `Global.latest_timestamp` is the on-chain clock and has a granularity of seconds. Good enough for rentals of minutes or longer.

## 6. Risks and unknowns
- **[U]** Hosted GoPlausible facilitator: uptime, rate limits, whether it sponsors fees on testnet, and whether it accepts extra app-call transactions.
- **[U]** Exact API for choosing the `upfront` flow per route in `@x402/hono@2.34.0`.
- algokit-utils is an alpha, so pin exact versions.
- The demo is API-monetization only. It has no state, concurrency, or lifecycle and is **not sufficient for rental semantics**.
