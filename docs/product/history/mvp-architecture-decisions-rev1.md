# MVP Architecture Decisions — Composable Rentals (Task 006)

> **Superseded (historical record).** Task 006 revision 1, kept unchanged below the title. Replaced by revision 2 (Task 006.1, approved at Gate B1): see `../mvp-architecture-spec.md` and `../mvp-architecture-decisions.md`. In particular, C1–C11 are superseded by the B/N/M/R/F/K/O/P/E invariants, and M1–M14 here are superseded by M1–M22 in revision 2.

Status: **all Proposed**, awaiting owner review. Specification: [`mvp-architecture-spec.md`](mvp-architecture-spec.md). These records add to the consolidated ADRs (`docs/decisions/product-architecture-decisions.md`, P1–P27) without changing them. Where a decision touches an existing ADR, it says so.

## Decisions

| ID | Decision | Rationale | Affects |
|---|---|---|---|
| **M1** | The MVP demonstrates **Rentals of Rentals** (Level C): an agency rents three components from independent providers and offers the composite as a new rental under the same protocol. Event production is the demonstration scenario, not the product. | It is the one property absent from both the original PAYG (bundles and pools hold nothing) and the competing x402 builds (payments, marketplaces, spending limits). It reuses the whole lifecycle instead of adding features beside it. | Narrative; supersedes the single-device scope of P14 *as the headline*, keeping P14's device as the fallback demo |
| **M2** | **Approach A**: independent provider rentals plus a composite managed by the agency (principal model). | Keeps provider ownership intact, needs no contract or custom x402 scheme, and fits the existing code. | §3, §7 |
| **M3** | **A composite is a resource**: same endpoints, states, error codes and x402 requirements. The customer's `rental-mcp` must work unchanged. | Closure under composition is the claim, and an unchanged client is its test. `ACQUIRING` is exposed as `SETTLING`/202. | AC5 |
| **M4** | **Customer pays first, then the agency pays the components**, with all component holds acquired at composite reservation time. | Reservation-first (P1) generalizes: an unbackable composite is refused before anyone pays. The agency never pays for an unsold composite. The cost is the refund duty in F5. | §6.2–6.3, C2, C5 |
| **M5** | **Back-to-back settlement** (customer → agency; agency → each provider at that provider's own quote), not a split. | Providers set their own prices and consent per rental. The composite record makes E1–E3 verifiable to the customer. | §7 |
| **M6** | **Defer the Pool split checkout** (one payment, many payees). Two later candidates: (a) a multi-payee atomic Algorand group, which needs a custom scheme or facilitator support [U]; (b) a deferred split through a settlement window, using `SplitLib` weights (metering-chain style). | Neither is verified on x402/Algorand, and neither is needed to prove closure. Payment atomicity would not give reservation atomicity anyway. | Mapping §4.1 |
| **M7** | Composite invariants C1–C11 (spec §8.2) become property tests, in the same style as the original invariant tests and I1–I6. | The original series found more bugs with invariants than with scenarios [V article 1]. | AC11 |
| **M8** [Q] | After a post-payment component failure (F5): **release** the components already paid for, and the agency absorbs their cost. The alternative of keeping them as inventory for the next customer is rejected for the MVP. | Simplest correct behavior; no inventory state. The agency's loss is bounded by C5. | F5 |
| **M9** | The agency's spending uses the **PR #4 payment core unchanged**, plus one new policy dimension: **C5, spend only against confirmed revenue**, bound per composite rental and enforced at the authorization linearization point. | An unattended process holding a key is the most dangerous component. It must be at least as constrained as a human-supervised agent. | P27; R5 |
| **M10** [Q] | Demo prices: composite 0.20, components 0.06 / 0.04 / 0.05 USDC; durations of 10 minutes. The policy caps in P9 (perTx 0.05, session 0.20) must be raised for the customer (≥ 0.20 per transaction) and set for the agency. | The existing caps would refuse the composite payment. | P9 (needs owner update) |
| **M11** | Composite hold ≤ min(component hold) − settle safety − agency activation budget (≈ 45 s with the current 90 s / 15 s values). | Prevents the composite hold from outliving its components (C3). | C3 |
| **M12** | **Cut line**: if the production signer and MCP payment tools (T1–T2) are not done by 2026-12-24, submit the single-provider demo and present the composite as a tested design with mock evidence only, never as live. | Honesty about schedule; P23-style evidence rules. | Roadmap §14 |
| **M13** | Customer access to components goes **through the agency gateway**, using the agency's component tokens; there is no token delegation to the customer. | Keeps provider-bound secrets (P20) and C7. Delegation (metering-chain capability proofs) is a later option. | §6.4 |
| **M14** | Rental-state evidence for the composite is **agency-attested**, and component state is **provider-attested**; only payments are on-chain. No smart contract, no on-chain registry. | P3 and P22 extended to two tiers. | §3.2 |

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| **Approach B, Pool-style cross-registry checkout with revenue distribution, as the MVP** | Requires either a smart contract (out of scope by task rule), a custom multi-payee x402 scheme (unverified facilitator support), or agency custody with off-chain splits (which is back-to-back settlement with a split label). It reproduces the original Pool's gap: nobody holds the underlying rentals, so it does not demonstrate RoR. Deferred, not discarded (M6). |
| **Agency pre-acquires components and sells from inventory** | The agency pays before any customer exists, so unsold time is a loss, and the demo then shows two disconnected flows rather than one composition. It remains a valid business mode later. |
| **Customer pays each provider directly (agency only orchestrates)** | This is not Rentals of Rentals: the customer must understand every provider, and the agency is a broker with no obligation. It also needs three customer payments. |
| **An atomic group of [customer → agency, agency → providers]** | Different signers, a custom scheme, and unverified facilitator behaviour. It still would not make the three providers' reservations atomic. |
| **Porting `RentalBundle` as is** | It does not lock members [V], which is exactly the bug the domain model already rejected (rental-domain-model §2.4). |
| **On-chain composite registry (Algorand Python app)** | The task rules forbid smart contracts. It would add evidence but not authority, and the time is better spent on the agent-side payment path. |
| **Generic event-management features** (schedules, attendee lists, venue calendars) | The event is the demonstration, not the product; the original series also rejected on-chain calendars [V article 2]. |
| **LLM executing money-moving steps** | Customer payments arrive asynchronously; obligations must be met by deterministic, journaled code (spec §5.2 rule 4). |
| **Automatic substitution of a failed component** | Changes the manifest the customer paid for; needs consent semantics. Out of scope. |

## Unresolved questions (owner)

1. **Q-M1 (headline):** Should RoR replace the single-device storyboard as the headline demo, or be an extension shown after it? The recommendation is RoR as the headline only if the cut line (M12) holds.
2. **Q-M2 (signer):** Which production signer design is approved for TestNet (local key file vs. other), for both the customer and the unattended agency? This blocks T1.
3. **Q-M3 (prices and caps):** Approve M10 values and the new caps for P9.
4. **Q-M4 (F5 policy):** Approve M8 (release paid components, agency absorbs the cost) and whether F5 must be shown live with a refund txid.
5. **Q-M5 (disclosure):** Should the composite's `get_resource` disclose its components (roles, providers) before purchase, or only after activation as evidence? The recommendation is roles before purchase and providers plus txids after activation.
6. **Q-M6 (Agency Agent):** Is a scripted manifest acceptable for the recording, with LLM-driven composition as a stretch goal (T7)?
7. **Q-M7 (accounts):** Phase 0 created three TestNet accounts. The MVP needs at least six (three providers, agency revenue, agency payer, customer), and seven if agent B is kept. Approve generating and funding them locally, outside the repo.
8. **Q-M8 (multi-provider MCP):** The MCP's one-provider-per-home rule (005.2.1) stays. Confirm that the agency service manages one home per provider internally, rather than relaxing the rule.
9. **Q-M9 (series accuracy):** The narrative cites four articles; confirm that the 2025-12-11 "Transitioning to Web3" post is excluded from the series, as assumed.
