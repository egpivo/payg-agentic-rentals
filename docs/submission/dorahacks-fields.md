# DoraHacks submission fields (ready to paste)

Track: **Agentic Commerce (x402 & Agentic Payments)**.

## Project name

PAYG Agentic Rentals

## Tagline

Renting is a lifecycle, not a payment.

## Short description

PAYG lets AI agents rent resources, not just pay for requests: reserve, pay over x402, activate, use and release, including rentals built from other rentals, with every step checkable.

## Full project description

x402 lets an AI agent pay for one request. Much of what an agent needs is rented for a period, though: a device, a venue slot, a livestream slot, or a package of all of them. A payment alone does not answer: is it mine before I pay? What did I actually get? Did everything get given back? Did I pay twice after a crash?

PAYG turns a rental into one managed lifecycle that an agent drives through MCP tools: discover → reserve → pay → activate → use → release. The agent holds the resource first and pays over x402 only against that hold, within the owner's spending policy; the rental becomes ACTIVE only after the provider settles that exact payment. A provider can sell a package that it builds by renting from other providers, including other packages: in the demo, a media campaign rents an event package and an ads slot, and the event package rents a venue, AV and a livestream slot (6 providers, 2 composite, 4 independent). When a provider stops answering, PAYG reports UNKNOWN / PARTIAL instead of ACTIVE, and reports recovery only after observing it. Release travels down the whole tree, and each layer's release obligations stay open until the provider confirms.

The demo video shows real Claude Code with the PAYG plugin on a local runtime with MOCK settlement, including a provider outage, its recovery and a full release. Separately, one single-provider rental ran end to end on Algorand TestNet with real TestNet USDC. It is a hackathon prototype: providers are simulated, recursive rentals are MOCK only, refunds are recorded as owed but not paid, and nothing has run on MainNet.

## Technical architecture

- **Agent side:** a `payg-rentals` plugin for Claude Code and Codex launches the PAYG MCP server (11 tools: 7 read, 4 lifecycle). The server holds the owner's spending policy, a `GuardedSigner` that is the only payment path and signs only after the policy approves, and a payment journal that recovers the same payment after a crash instead of signing a second one.
- **Provider side:** each provider is a rental server with exclusive holds, x402 payment on activation, access tokens and release. A composite provider is a provider too: it rents its parts from other providers over the same protocol, pays them itself and tracks a release obligation for each part.
- **Read model:** a read-only dashboard reads the same state as the agent's tools.
- **Stack:** TypeScript monorepo, Node ≥ 22.13 with `node:sqlite`; `@x402/core` and `@x402/avm` (exact scheme, USDC on Algorand); a MOCK-only port to Cloudflare Workers and Durable Objects serves the public read-only site.

## Algorand and x402 integration

- Activation endpoint `POST /rentals/:rentalId/activate`: without payment it returns HTTP 402 with a `PAYMENT-REQUIRED` header for the exact quote of the held rental; with `PAYMENT-SIGNATURE` it verifies and settles through the x402 facilitator, then activates.
- Algorand TestNet: one single-provider rental, 2026-12-26: reserve → policy check → pay 0.05 TestNet USDC (ASA 10458941) through the GoPlausible facilitator with the fee sponsored → activate → use → release. Keys stayed in encrypted keystores on the owner's machine; the agent never held a key.
- PAYG labels every result `MOCK` or `testnet` and records `testnet` only after the indexer confirms the transaction on chain.

## Key differentiators

1. **Rentals of rentals over one protocol.** A package is just another provider; a package can contain a package (tested to depth two).
2. **Payment bound to a hold and to activation.** No payment without a reservation, no activation without a settled payment for that exact quote, no second payment after a crash; a policy denial produces zero signatures.
3. **Accountable to the end, including failures.** Unconfirmed state is never shown as active; release obligations persist through outages and restarts until confirmed.

## Links

- GitHub: https://github.com/egpivo/payg-agentic-rentals
- Website: https://payg.egpivo.dev
- Demo video: https://www.youtube.com/watch?v=whQJi_HeD0A
- Dashboard (MOCK, read-only): https://payg.egpivo.dev/dashboard
- Evidence: https://github.com/egpivo/payg-agentic-rentals/blob/main/docs/submission/evidence-map.md

## TestNet transaction evidence

- Rental payment: [`5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ), round 70587431, 0.05 TestNet USDC, fee sponsored
- USDC opt-ins: [`V2U5RUPE…UZHA`](https://lora.algokit.io/testnet/transaction/V2U5RUPE3MVCXPH6CE34XTGNZIN5S3NO3NNCPYFKEKBNKRZ7UZHA) (payer), [`BGL2QFZL…Q7PQ`](https://lora.algokit.io/testnet/transaction/BGL2QFZLSMGP7IXMS7OHP7PWGF4EQRCDIGWA2SJNKGL4ENO4Q7PQ) (provider)
- Evidence with raw indexer responses: `docs/operations/evidence/e1/README.md`

## Project logo

`apps/cloudflare/src/staging/icons/icon-512.png` (512×512 PNG; also served at https://payg.egpivo.dev/icon-512.png).
