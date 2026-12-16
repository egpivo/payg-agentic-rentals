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
