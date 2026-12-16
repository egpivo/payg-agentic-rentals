# Competition Positioning

Evidence level: **none of the competitor implementations have been inspected.** Everything below comes from listing descriptions as read by the owner/GPT on 2026-12-16 (`docs/research/hackathon-requirements.md`). The "Our hypothesis" column is a hypothesis and must not appear as a claim in the submission.

## Landscape (description-level)
| Project | Described focus | Overlap with us | Our hypothesis (unverified) |
|---|---|---|---|
| ComputeX (#48065) | Pay-per-job GPU marketplace, x402 USDC on Algorand, on-chain proof | resource provision | Job-based; probably no hold/renew/release lifecycle |
| TrustMesh (#48061) | Multi-agent payments in atomic transaction groups | payment coordination | Atomicity across payments, not resource exclusivity; worth studying for our Phase-4 atomic idea |
| AgentPay | Agent payment routing, budgets, settlement | spending control | Payment infrastructure, not resource lifecycle |
| MandateGuard, Agent Spend Policy Engine, Sachet | Spending limits, approvals, policy | our agent-side policy | Policy is table stakes; we do not lead with it |
| KRAVEN | Agent discovery, payment, verification | discovery + evidence | Marketplace-style |
| AIHUB, Agent-Market, Algogent, modu, AlgoPe | x402 paywalls / marketplaces | x402 usage | Pay-per-call |
| Facet, VeriPass, Shadow | Domain-specific paid data | — | Pay-per-call / per-time data access |

## Positioning statement
We do not compete on "agents can pay" or "agents have budgets". We compete on **what an agent can do after it pays: hold an exclusive resource for a time, extend it, and give it back**, with concurrency handled before money moves.

## Differentiation (claims we can make, each backed by our own implementation)
1. Rental lifecycle as first-class operations (reserve, activate, renew, release).
2. Exclusive access enforced at the resource (the device checks the renter live).
3. A second agent is refused **before** payment, which the demo shows.
4. Renewal extends paid time and never resets it (a bug fixed from the original protocol).
5. Agent-side key custody and policy before signature.
6. Grounded in prior published PAYG research.

Phrase any comparison as "unlike pay-per-request flows…", never "unlike ComputeX…".

## Judging criteria mapping
| Criterion | Evidence we provide |
|---|---|
| Innovation & creativity | lifecycle for agents; refusal-without-payment |
| Technical merit | domain model + invariants, settle-before-grant, reconciliation, property tests |
| Potential impact | resource-agnostic; maps to space, equipment, digital and bundle rentals |
| Learning & collaboration | audit docs, ADRs, prior-work bug fixes |
| Presentation & demo | storyboard (`docs/demo/demo-storyboard.md`) |
| TestNet proof | ≥ 3 txids (activation A, renewal A, activation B) |

## To do before submission
Open ComputeX, TrustMesh and KRAVEN repos/videos (if public) and update this table with verified facts or remove the hypotheses.
