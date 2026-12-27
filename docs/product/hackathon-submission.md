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
The owner operating Claude Code personally, with the PAYG console beside it, in MOCK mode. Setup is sped up; the rest is real time. The narration is an AI voice (MiniMax). Details and the edit list: `docs/demo/video/README.md`.
1. Ask for a media campaign; PAYG offers one package built from other rentals.
2. Reserve it and pass the spending-policy check.
3. Activate and pay 0.2 USDC (MOCK). The console shows 6 providers: 2 composite, 4 independent.
4. Use it: unlock the venue, power on AV, start the stream, publish the ad.
5. Release: every layer ENDED, every release obligation done.
6. Last 16 s: the one real TestNet rental payment on a public explorer (0.05 USDC, fee sponsored).

Provider outage and recovery (UNKNOWN / PARTIAL, then COMPLETE) is not in this video. It is shown in an earlier automated recording (Take 5) and covered by tests: `docs/demo/EVIDENCE.md`.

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
- **One real rental has run on Algorand TestNet** (2026-12-26), shown in the last 16 s of the video: a single-provider rental through the same PAYG MCP tools, reserve → pay → activate → use → release. Payment: 0.05 TestNet USDC, fees sponsored by the facilitator, tx [`5EZLVJU5…7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ). PAYG labels it `testnet` after the indexer confirms it on chain. Keys stayed in encrypted keystores on the owner's machine.
- **Judging criterion "proof of transactions on TestNet or MainNet":** met for one single-provider rental (above). Recursive packages, failure recovery and refunds have run only in MOCK. Nothing has run on MainNet and nothing is deployed.
- Not available: renewal by agents, refund settlement (refunds are recorded as owed, not paid), and real third-party providers. Every demo provider is simulated.

## Try it
```
npm ci && npm run payg:up
```
Then install the `payg-rentals` plugin in Claude Code or Codex (`docs/integrations/README.md`) and ask "What can I rent?".
