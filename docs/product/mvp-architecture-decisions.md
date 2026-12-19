# MVP Architecture Decisions — Composable Rental Protocol (Tasks 006 / 006.1)

Status: revision 2. Specification: [`mvp-architecture-spec.md`](mvp-architecture-spec.md). These records **add to** the consolidated ADRs (`docs/decisions/product-architecture-decisions.md`, P1–P27) and do not edit them. Conflicts with existing ADRs are listed explicitly in the last section.

Status key:
- **Accepted (Gate B1, 2026-12-19)**: the owner approved the architecture direction, M15 (limits) and M17 (account model). Rows marked "Owner-directed" are Accepted.
- **Proposed**: implementation-level detail, to be confirmed by the task that implements it.

The M15 limits are **MVP configuration limits**, not fundamental restrictions of the protocol.

## Decisions
| ID | Decision | Status |
|---|---|---|
| **M1** | Rentals of Rentals is the primary product narrative. The single-provider rental stays as the fallback demo and the foundational integration test | Owner-directed |
| **M2** | Back-to-back (principal) settlement for the MVP. The customer sees one checkout; each provider keeps its own price and wallet. It is never described as atomic multi-payee settlement | Owner-directed |
| **M3** | A composite is a resource of the same protocol. The customer client is unchanged; `ACQUIRING` surfaces as `SETTLING`/202 | Owner-directed |
| **M4** | Order: all component holds at composite reservation, then customer settlement, then component payments. The Composite Provider never pays for an unsold composite | Proposed |
| **M5** | **Generic Composite Provider.** The agency is a deployment name only; there are no event-specific types anywhere in the core | Owner-directed |
| **M6** | Pool split checkout and settlement windows are **future settlement strategies** behind a minimal layer-C boundary (spec §7.1). Neither is implemented in the hackathon | Owner-directed |
| **M7** | Composite invariants B/N/M/R/F/K/O/P/E (spec §8) become property tests | Proposed |
| **M8** | After a post-payment component failure: refund the customer in full, release the unpaid holds, and absorb the paid components (no inventory reuse in the MVP) | Proposed |
| **M9** | The Composite Provider's spending uses the PR #4 payment core unchanged, plus a provider-wide exposure ledger (M16) | Proposed |
| **M10** | Demo amounts: composite 0.20, venue 0.06, AV 0.04, livestream 0.05 USDC; 10 min. **Narrow TestNet policies per payer; global caps are not raised silently** | Owner-directed (values); policy files need approval |
| **M11** | N3 hold nesting with the current values (90 s holds, 15 s settle safety [V]) gives a composite hold of ≤ 45 s; to be measured in a dry run | Proposed |
| **M12** | December 24 checkpoint: if the live payment path or the primitive MCP lifecycle is not ready, finish the single-provider live demo; composition is shown with labeled mock evidence only | Owner-directed |
| **M13** | Access goes through the Composite Provider's gateway using component tokens; no token delegation (metering-chain-style delegation is future) | Proposed |
| **M14** | Payments on-chain; composite state attested by the Composite Provider; component state attested by each provider; no contracts | Owner-directed (P3/P22 extended) |
| **M15** | **Recursive composition:** a depth-two mock integration test is mandatory and a live depth-two run is optional. Limits: `MAX_DEPTH = 2`, `MAX_COMPONENTS = 8`, `MAX_LEAVES = 16`. Self-reference and duplicates are rejected locally; cycles via declared `compositionPath` and the `X-Composition-Path` hop guard, **among cooperating composites only** | Accepted (test and limits as MVP configuration) |
| **M16** | **Shared financial authority:** one exposure ledger and lock per Composite Provider spans all component providers; credential stores stay per provider. The existing provider-bound payment journals are unchanged; the ledger is a new, separate locked file consulted at the authorization linearization point | Owner-directed (principle); design Proposed |
| **M17** | **Account model:** the revenue account receives customer payments and is never counted as liquidity. The payer account (the only spending key) pays components and refunds from owner-funded working capital `W`. Preflight: `E_out + R_res + R_due + Σc + P ≤ W − feeReserve` | Proposed |
| **M18** | **Exposure persistence:** unknown, ambiguous and abandoned payments count against limits until evidence releases them (implemented for the single payer in Task 005.4.1 A3; extended to the ledger in 008.1) | Owner-directed |
| **M19** | **Observation-based routing:** a fresh component observation per operation (MVP); fail closed with `COMPONENT_UNVERIFIED` / `COMPONENT_NOT_ACTIVE`; `DEGRADED` plus reconciliation. Remaining races documented (spec §8.4) | Owner-directed (principle); window Proposed |
| **M20** | **Truthful refunds:** `REFUND_DUE` → `REFUND_PENDING` → `REFUNDED` only on a confirmed refund txid; an absent refund after its lastValid round needs a new, owner-approved refund intent (no automatic re-signing) | Owner-directed |
| **M21** | **Compensation is a persisted obligation** (K1): holds and rentals to release are recorded before the attempt and cleared only on verified release | Owner-directed |
| **M22** | Component identity = `(providerId, resourceId)`, with `providerId` = normalized base URL + `payTo`. Role labels are free configuration text | Owner-directed |

## Rejected alternatives
| Alternative | Reason |
|---|---|
| Pool-style split checkout as the MVP | Needs a contract or an unverified multi-payee x402 scheme; holds nothing, so it does not demonstrate RoR. Kept as a future strategy (M6) |
| Agency as a special protocol entity / event-specific domain classes | Breaks closure and genericity (M5) |
| Pre-acquired inventory | The provider pays before any sale; disconnected flows |
| Customer pays each provider directly | Not RoR: the customer must understand every provider; three customer payments |
| Independent per-provider spending budgets for one Composite Provider | Together they would allow overspending (M16) |
| Counting customer revenue as refund liquidity automatically | Funds in one account do not fund another (M17) |
| Treating `expiresAt + grace` as proof that a transaction window closed | Wall-clock time is not chain time (Task 005.4.1 A1) |
| Porting `RentalBundle` | Does not lock members [V] |
| On-chain composite registry | No contracts (task rule); evidence, not authority |
| LLM executing money-moving steps | Obligations must be met by deterministic, journaled code |
| Automatic substitution of a failed component | Changes what the customer paid for |

## Conflicts and interactions with existing ADRs
| Existing | Interaction | Resolution proposed |
|---|---|---|
| **P14** (demo = single simulated device) | M1 makes RoR the headline | P14 remains the fallback demo; update its status at Gate B1 |
| **P9** (caps: perTx 0.05, session 0.20 USDC) | The customer must pay 0.20 in one transaction; the Composite Provider needs its own caps | Separate per-payer TestNet policy files (M10), not a global raise; owner approval |
| **P24** ("re-sign only after lastValid passed and chain absence confirmed") vs **P27** (never re-sign) | M20 refund replacement after absence | Keep P27: replacement = a *new* intent, owner-approved, never re-signing the old one. P24's re-sign clause stays superseded in practice; record at Gate B1 |
| **P20 / 005.2.1** (one secrets home per provider) | M16 needs one budget across providers | Compatible: credentials stay per provider; only the exposure ledger is shared |
| **P27 provider-bound journal** | Exposure across journals | New ledger (M16); journals unchanged |
| **P18** (late/orphaned payments → `refund_due`, manual refund) | M20 adds `REFUND_PENDING` and truthful reporting | Extends P18; manual refunds remain acceptable for the MVP |
| **P8** (eight MCP tools) | No new customer tool; a `publish_composite` tool is a stretch goal | Unchanged unless the stretch goal is approved |
| **Task 006 rev 1, C1–C11** | Replaced by B/N/M/R/F/K/O/P/E | Rev 1 is superseded by this document |

## Owner decisions recorded at Gate B1 (2026-12-19)
- Architecture direction approved. M15 is approved as MVP configuration limits. M17 is approved: **one** agency spending signer for component payments and customer refunds.
- Task 005.5 signer direction is approved: a dedicated low-value TestNet local signer with an **encrypted keystore**, unlocked by an explicit operator action, with no plaintext password stored beside it.

## Still open
- Account creation and funding, secret access, a real signer, a live facilitator and transactions: each needs a separate approval at Gate E1.
