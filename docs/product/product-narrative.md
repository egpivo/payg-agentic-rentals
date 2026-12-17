# Product Narrative

Accuracy notes for presenters:
- The original PAYG series is **four** published articles (service/article contracts incl. subscriptions, rental services, multi-provider pool checkout, private gallery demo), not five.
- Do **not** say "atomic": payment and activation are coordinated (reservation lock + reconciliation), not atomic.
- Do **not** say rentals are recorded on-chain: payments are; rental state is provider-attested.

## One sentence
AI agents can already pay per API call; PAYG Agentic Rentals lets them **rent**: reserve an exclusive resource, pay with USDC over x402 on Algorand, use it, renew it, and release it, without paying for something another agent already holds.

## 30 seconds
Most agent-payment demos sell one API response at a time. Physical and scarce resources, like a test instrument, a lab bench or a licensed seat, don't work that way. Only one agent can hold the resource, access has a start and an end, and an agent that pays to renew should get more time, not a reset clock. We built a rental lifecycle for agents. The agent reserves first, so a second agent is turned away **before** it pays. It pays with x402 USDC on Algorand. The device itself checks that the agent currently holds the rental. The agent can renew (pay again, time extends) or release early for the next agent. Every payment is an Algorand TestNet transaction the agent verifies itself.

## Two minutes (technical)
1. **Why pay-per-request is not enough.** x402 answers "did this request pay?" It does not answer "who holds this device until when?". If two agents race for one instrument under pay-per-request, both can pay and one is left with nothing, or worse, both are let in.
2. **Domain foundation.** The rental rules come from my earlier PAYG work, a Solidity protocol and article series. There, `RentalBase` tracks exclusive resources, the current renter and an exclusive-until timestamp, and `AccessLib` extends access on renewal. We keep those semantics and drop the EVM mechanics. We also fixed a bug found during the audit: the original pay-per-use renewal overwrote the remaining paid time.
3. **Lifecycle.** Reserve (a short hold, no money) → activate (x402 payment) → active (the access token is checked live by the device) → renew (a new x402 payment; the expiry extends from the current end, never from now) → release (frees the device immediately; no refund, and the agent is told so up front) or expiry.
4. **Payment layer.** The agent runs a local MCP plugin. Before signing, it checks per-transaction and session caps, the payee allowlist and the asset. It signs a USDC asset transfer with its own Algorand session account through the official `@x402/avm` scheme, and it journals the transaction id *before* sending. The provider verifies through an x402 facilitator, checks the rental is still payable, settles, and only then activates. The settle-before-grant ordering is deliberate: the SDK's default middleware ordering would run our handler before settlement. Our provider therefore calls the facilitator's verify and settle itself (manual facilitator settlement), which we verified with a real TestNet payment; it still speaks standard x402 headers, so any stock x402 client works.
5. **Concurrency and failure.** A database lock at reservation time serializes agents. Transaction ids are unique, so a replayed payment cannot buy a second rental. If confirmation times out, both sides reconcile against the chain, and a late payment is flagged for refund instead of silently granting or silently keeping the money.
6. **Why Algorand.** USDC is a native asset (ASA), so a payment is a plain asset transfer. Algorand's consensus does not fork, so once a transaction is confirmed in a block it is final: "paid" means paid. Blocks come roughly every three seconds. Every payment is public evidence any judge can open on TestNet. With the hosted x402 facilitator we use (GoPlausible), the facilitator paid the network fees in our TestNet runs (verified on-chain: the agent's transfer carried a zero fee); the demo still gives agents a little ALGO in case that policy changes.
7. **What you'll see.** Agent A rents a test device, runs a measurement, renews, measures again, releases. Agent B is refused while A holds the device, its journal shows zero signatures, and then it succeeds after A releases. Every payment links to TestNet.

**Presenter accuracy (Task 003.1):** say "final once confirmed", not "instant". Our two TestNet payments took about 5–6 s end to end; present that as observed, not guaranteed. Fee sponsorship was observed on TestNet with this facilitator; do not generalize it to all facilitators or to MainNet. Payments are on-chain evidence; who holds the device is the provider's record, not an on-chain fact.

## Judging narrative (criterion → message)
- **Innovation:** agents acquiring and releasing exclusive resources, not buying API calls.
- **Technical merit:** reservation-first coordination, settle-before-grant, live access enforcement, agent-side policy, reconciliation.
- **Impact:** any time-based exclusive resource (equipment, space, seats) uses the same protocol, and PAYG already models space, equipment, digital and bundled rentals.
- **Learning & collaboration:** public audit trail (`docs/`), ADRs, bugs found in the prior work.
- **Demo:** two agents, one device, visible refusal-without-payment.
- **Transaction proof:** TestNet txids for activation and renewal, linked in the README.
