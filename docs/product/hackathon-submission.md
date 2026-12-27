# Hackathon submission: PAYG Agentic Rentals

Draft for the AlgoBharat Regional Hackathons, Agentic Commerce (x402 & Agentic Payments) track. Owner review is required before submission. Fields marked *TBD* are filled in at submission.

- **Repository:** https://github.com/egpivo/payg-agentic-rentals (*becomes public after owner approval*)
- **Demo video (3 min):** *TBD, YouTube link*
- **Evidence index:** `docs/demo/EVIDENCE.md`
- **TestNet rental evidence:** `docs/operations/evidence/e1/README.md`

## One line
**Renting is a lifecycle, not a payment.** PAYG lets an AI agent rent a resource, pay for it, use it, and give it back as one managed lifecycle, even when the resource is a bundle of other rentals.

## The problem
x402 lets agents pay for a single HTTP request. Much of what an agent needs is *rented*: a device, a venue slot, a livestream slot, or a package of all of them. A rental has to be held before it is paid for and activated before it is used. It also has to be released when the job ends, including every part underneath. And a crash in the middle of a payment must not lead to a second payment. In the services we reviewed, this lifecycle is left to each provider's own application logic.

## What PAYG does
- **Reservation-bound payments.** The agent reserves first, and pays over x402 only against that hold. The owner's spending policy and a guarded signer decide every payment, not the agent's prompt. A second renter is refused before any payment is requested.
- **Recursive rentals.** A provider can sell a package that it builds by renting from other providers, including other packages. The demo campaign is 6 providers: 2 packages and 4 independent providers. Each layer holds, pays and releases on its own.
- **Verifiable lifecycle.** Every step has a state you can check. When something cannot be confirmed, PAYG says UNKNOWN, STALE or PARTIAL, never ACTIVE.

## What the video shows
A real Claude Code session and the live dashboard, recorded in one continuous run. Only the agent's thinking time is shortened, and the edit list is in `docs/demo/video/payg-demo-edits.json`:
1. Discover the package.
2. Reserve and activate it.
3. Show the MOCK payment evidence.
4. Start the livestream.
5. The livestream provider goes down: PAYG shows UNKNOWN / PARTIAL.
6. The provider is restored: every layer is LIVE / COMPLETE again.
7. Release: every layer is ENDED and every release obligation is done.

Every scene was checked automatically against the dashboard API during recording.

## How it is built
- TypeScript monorepo:
  - agent runtime and MCP server (11 tools) for Claude Code and Codex;
  - provider rental servers and a generic composite provider;
  - a read-only dashboard.
- Payments use x402 (`@x402/core`, `@x402/avm`, exact scheme, USDC on Algorand), with a policy-checked `GuardedSigner` as the only payment path. A crash after signing recovers the exact same payment bytes.
- The rental rules are ported to TypeScript from ideas in the author's earlier PAYG Solidity protocol. Those contracts are not part of this repository.

## Honest status
- **Settlement in the demo is simulated (MOCK)** by a local x402 mock facilitator. Nothing in the demo touches a blockchain.
- Our Phase 0 spike settled two real 0.01 USDC transfers over x402 on Algorand TestNet. That spike code is outside this repository, and those transfers were not part of a rental.
- **One real rental has run on Algorand TestNet** (2026-12-26), outside the video: a single-provider rental through the same PAYG MCP tools, reserve → pay → activate → use → release. Payment: 0.05 TestNet USDC, fees sponsored by the facilitator, tx [`5EZLVJU5…7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ). PAYG labels it `testnet` after the indexer confirms it on chain. Keys stayed in encrypted keystores on the owner's machine.
- **Judging criterion "proof of transactions on TestNet or MainNet":** met for one single-provider rental (above). Recursive packages, failure recovery and refunds have run only in MOCK. Nothing has run on MainNet and nothing is deployed.
- Not available: renewal by agents, refund settlement (refunds are recorded as owed, not paid), and real third-party providers. Every demo provider is simulated.

## Try it
```
npm ci && npm run payg:up
```
Then install the `payg-rentals` plugin in Claude Code or Codex (`docs/integrations/README.md`) and ask "What can I rent?".
