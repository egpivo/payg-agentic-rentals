# MVP Architecture & Acceptance Specification — Composable Rental Protocol for Agents

Status: **proposal, revision 2 (Task 006.1)**. Nothing in this document is implemented unless it is marked **[V]**. Related documents:
- decisions: [`mvp-architecture-decisions.md`](mvp-architecture-decisions.md) (`M…`);
- task plan and statuses: [`implementation-roadmap.md`](implementation-roadmap.md);
- the Task 007.1 domain specification: [`../architecture/composition-domain-spec.md`](../architecture/composition-domain-spec.md).

Legend: **[V]** verified in source, article, this repo or on TestNet · **[P]** proposal · **[U]** unverified assumption · **[Q]** owner question

Revision 2 incorporates the owner's directions (Task 006.1):
- the Composite Provider is generic;
- settlement is a separate strategy;
- depth-two composition is mandatory, as a mock test;
- one spending authority per Composite Provider, with refund solvency;
- backing is verified by observation;
- `REFUND_DUE` is never shown as `REFUNDED`.

## 1. Product vision
**A composable rental protocol for agents.** Any participant can, at the same time:
- own resources;
- provide rentals;
- rent from other providers;
- compose independently owned rentals;
- offer the composition as a new rental **through the same protocol**.

This is **Rentals of Rentals (RoR)**.

The architectural claim, stated precisely: **closure under composition, with backed rental obligations, independent provider ownership and replaceable settlement mechanisms.**

The MVP does **not** claim, and the narrative must not imply:
- arbitrary-depth composition (only bounded depth 2 is tested);
- distributed atomicity across providers;
- trustless rental state (only payments are on-chain);
- cycle detection across providers that do not cooperate (§6.3).

**Event production is configuration, not product.** The demo configures:
- three primitive resources (venue, AV, livestream);
- one composite ("Event Package");
- in tests, a second-level composite ("Media Campaign Package" = Event Package + Advertising Distribution).

No protocol component knows these names.

## 2. Lineage: inherited, new, future
| Capability | Origin | Status here |
|---|---|---|
| One accounting core, many access rules | `PayAsYouGoBase` [V article 1] | **Inherited** as catalog + pricing [V Phase 1]; the ledger is replaced by direct x402 payment |
| Exclusivity now, not calendars | `RentalBase` [V article 2] | **Inherited** [V Phase 1: `isOccupied`, I1] |
| Renewal extends from max(now, expiry) | `AccessLib.computeExpiry` | **Inherited** [V] (fixes the original overwrite bug) |
| One checkout, many payees, deterministic split | `PoolRegistry` + `SplitLib` [V article 3] | **Future settlement strategy**; not implemented |
| Cross-registry members `(registry, serviceId)` | `PoolRegistry` memberKey [V] | **Adapted**: component identity `(providerId, resourceId)` |
| Composition holds the underlying resources | — (bundles and pools hold nothing [V]) | **New**: backed obligation |
| Composite exposed as a rental of the same protocol | — (pool-of-pools possible via `IServiceRegistry`, untested) | **New**: closure |
| Settlement windows, disputes | metering-chain [V README, domain spec] | **Future settlement strategy** |
| Capability delegation (signer ≠ owner) | metering-chain [V README] | **Future**: access delegation instead of gateway routing |
| Invariant-driven testing | Foundry invariants [V]; metering-chain invariant matrix | **Inherited as method** |
| Reservation-first, settle-before-grant, txid reconciliation | this project [V Phase 1] | **Reused** at both tiers |
| Never re-sign, evidence-gated resolution, exposure | this project [V PR #4 Draft, mock only] | **Reused** for the Composite Provider's spending |

## 3. Architecture

### 3.1 Layers
| Layer | Responsibility | Must not contain |
|---|---|---|
| **A. Rental Domain** (`packages/rental-domain`) | Resources, lifecycle, exclusivity, time bounds. **Composition:** manifests, component references, backing, nesting, compensation obligations. Pure, no I/O | HTTP, x402, chain, event vocabulary |
| **B. Composition Engine** | Generic orchestration: manifest validation, component reservation, activation, routing, release propagation, recovery, nesting | Event names; settlement mechanics |
| **C. Settlement Strategy** | How obligations to components are paid. MVP: **back-to-back**; future: Pool split, settlement windows | Rental lifecycle rules |
| **D. Payment Infrastructure** | Intent, policy, PaymentCoordinator, GuardedSigner, journal, signing claims, txn validation, reconciliation [V PR #4] | Composition logic |
| **E. Protocol / Agent Interfaces** | Provider HTTP + x402 [V], MCP tools [V partial], demo scripts | Composite-specific client paths |
| **F. Demonstration** | Configuration: resources, manifests, prices, roles | Code |

### 3.2 Roles are capabilities, not entity types
A **Composite Provider** is one deployment of the generic composition engine, in two protocol roles:
- **provider**: it serves the standard rental HTTP protocol for its composite resources;
- **renter**: it is a client of its component providers, using the agent-side payment core and one credential store per component provider.

"Agency" is a demo deployment name only. A Composite Provider can itself be a component of another one (§6.3).

### 3.3 State ownership
| State | Authority | Third-party verifiable? |
|---|---|---|
| USDC payments (every edge) | Algorand | **Yes** |
| Primitive rental state | each primitive provider's DB | No (provider-attested) |
| Composite rental and composition record | Composite Provider DB | No (attested); its component *payments* are verifiable |
| Credentials, payment journal, exposure ledger | each payer's local store | No |
| Orchestration decisions | composition engine (deterministic code) | — |

**Consistency statement:** there is no atomicity and no instantaneous cross-provider consistency. A composite is **serialized, idempotent, reconcilable and observation-verified** (§8.4).

### 3.4 Component view
```mermaid
flowchart LR
  subgraph Cust[Customer]
    CA[Customer Agent] -->|MCP| CM[rental-mcp, unchanged]
  end
  subgraph CP1[Composite Provider L1 - Event Package]
    E1[provider facade\nsame HTTP protocol] --> CE1[composition engine]
    CE1 --> ST1[settlement strategy:\nback-to-back]
    ST1 --> PC1[payment core\nshared authority + exposure ledger]
    CE1 --> GW1[access gateway]
  end
  subgraph Prims[Independent primitive providers]
    V[venue]
    A[AV]
    L[livestream]
  end
  CM -->|reserve, x402 pay, operate| E1
  PC1 -->|x402 pay| V & A & L
  GW1 -->|component tokens| V & A & L
  subgraph CP2[Composite Provider L2 - Media Campaign, tests only]
    E2[same code, other config]
  end
  E2 -->|normal provider protocol| E1
  E2 --> AD[advertising provider]
```

## 4. Mapping to the original architecture
| Existing concept | Existing implementation [V] | Algorand MVP [P] | Reuse / New |
|---|---|---|---|
| PAYG Core | `PayAsYouGoBase` registry, `earnings`, pull `withdraw` | Catalog per provider; x402 to `payTo` | Reuse (done) |
| RentalBase | `exclusive`, `available`, `currentRenter`, `exclusiveUntil`, lazy expiry | `rental-domain` | Reuse (done) |
| AccessLib | `computeExpiry`, `isValid` | `computeExpiry`, strict `<` | Reuse (done) |
| SplitLib | `mulDiv` split, remainder to first | Ported, unused [V] | Future Pool strategy |
| RentalBundle | One registry, equal split, **no member lock** | — | Replaced by backed composition |
| PoolRegistry | Cross-registry membership, weights, fee, atomic split + access | Membership → manifest; split deferred | Adapt / defer |
| IServiceRegistry / IPoolAccess | `getService`, `hasPoolAccess` | Provider HTTP protocol; composite entitlement checked by the gateway | Reuse (protocol) |
| Cross-registry composition | `memberKey = H(registry, serviceId)` | `H(providerId, resourceId)` | Adapt |
| Rentals of Rentals | Absent | Composite Provider (provider + renter) | **New** |
| MCP agent interface | Read + reserve tools [V]; activate, operate, release missing | Customer uses the same tools against any provider | Reuse; Task 005.6 prerequisite |
| x402 settlement | Provider manual facilitator settlement [V]; agent payment core, mock signer [V Draft] | Every edge | Reuse; Task 005.5 prerequisite |

### 4.1 Four notions of composition, kept distinct
| | Revenue routing | Pool membership | Rental-backed composition | Principal-based resale |
|---|---|---|---|---|
| Question | Who gets which share of one payment? | Which services form a product? | Are the underlying resources actually held? | Who owes the buyer; who pays providers? |
| Original | `purchasePool` split [V] | `createPool`/`addMember` [V] | — | — |
| MVP | **Not used** (future strategy) | **Adapted** as the manifest | **Implemented** | **Implemented** (back-to-back) |
| Provider consent | none per purchase | operator adds members | per rental | per rental |
| Risk carrier | nobody holds anything | — | Composite Provider | Composite Provider |

The MVP is **rental-backed composition with principal-based resale**. A Pool strategy could later sit under the same composition (a layer-C swap) where providers agree to a split.

## 5. Composition model
Types and rules are in [`composition-domain-spec.md`](../architecture/composition-domain-spec.md). In summary:
- **ComponentRef** = `(providerId, resourceId)` plus a free-text role label from configuration and the quoted terms. `providerId` is a stable provider identity (normalized base URL + `payTo`), never a role.
- **CompositionManifest** contains:
  - components (1…`MAX_COMPONENTS`);
  - composite price and duration;
  - the settlement strategy id;
  - the declared dependency path;
  - `manifestId = H(canonical manifest)`.

  It is **immutable**: a change produces a new id, and quotes, reservations and rentals bind the id.
- **CompositeResource**: a standard `Resource` with `kind: "composite"`, `manifestId`, `compositionPath`, `depth`.
- **CompositeRental**: the standard rental record plus component references (rentalId, credential ref, payment ref, last observation) and compensation obligations.

## 6. Rentals of Rentals lifecycle

### 6.1 Customer-visible
This is identical to a primitive rental: reserve → (402) pay → `ACTIVE` → operate → release / expire. The internal steps surface only as the existing `SETTLING`/202. **No composite-specific client.**

### 6.2 Internal (back-to-back strategy)
1. **Reserve.** CAS-lock the composite, then reserve every component in parallel, persisting stable per-component request ids and renterKeys first.
   - All holds acquired: `HELD`, with `holdUntil ≤ min(component holdUntil) − margin` (N3).
   - Any refusal: record release obligations for the acquired holds (K1), attempt the releases, and return `409 COMPONENT_UNAVAILABLE`. **Nothing is paid.** Holds are reported as released only after the release is verified.
2. **Customer settlement.** Before verify/settle, all component holds must still be valid, and the **financial preflight** (§7.3) must pass. Then the customer payment is settled (manual facilitator settlement [V]).
3. **Acquire.** Each component is paid through the shared payment core, bound to the confirmed customer revenue (F2). Payments may run in parallel. Each has a durable intent, a signing claim and one txid.
4. **Backed.** When every component is observed `ACTIVE` with this provider as renter, the composite becomes `ACTIVE` with `exclusiveUntil ≤ min(component exclusiveUntil) − skew` (N4). The refund reservation is then released.
5. **Use.** Operations are routed after observation-based verification (§8.4).
6. **End.** Release or expiry creates release obligations for every component (K2), and the releases are idempotent.

**Never usable while unknown.** If any component payment or activation is unknown, the composite stays `ACQUIRING` (shown to the customer as `SETTLING`/202) until reconciliation decides. Nothing is re-signed: recovery uses the original intent and txid [V P27].

### 6.3 Recursive composition (depth two)
- A Composite Provider uses **any** provider through the normal protocol, and a composite component changes nothing in the engine.
- **Bounded limits (MVP):** `MAX_DEPTH = 2`, `MAX_COMPONENTS = 8` per manifest, `MAX_LEAVES = 16`.
- **Self-reference and cycles:**
  1. **Local (verifiable):** a manifest must not reference its own provider id, and component ids must be unique.
  2. **Declared path:** each composite resource publishes `compositionPath` (the provider ids from the top down to and including itself) and `depth`. A composite refuses a component whose path contains its own id, or whose depth + 1 > `MAX_DEPTH`.
  3. **Runtime hop guard:** reservations from a composite carry `X-Composition-Path`. A composite receiving one refuses it if the path contains its own id or the path is too long. Primitive providers ignore the header.
- **Not verifiable across independent providers:** a component that lies about its path, or strips the header, can hide a cycle or extra depth. The MVP rejects cycles only among **cooperating** composites. A hidden cycle still cannot loop forever and moves no money: every hop needs a real, expiring hold, and holds are free.
- **Time nesting composes transitively:** each level enforces N3/N4 against its direct components.

### 6.4 Composite state machine
```mermaid
stateDiagram-v2
  [*] --> HELD: all component holds
  [*] --> REFUSED: a component unavailable (release obligations recorded)
  HELD --> EXPIRED: hold lapses (release obligations)
  HELD --> SETTLING: customer payment verified, txid claimed, preflight passed
  SETTLING --> HELD: settle failed definitively
  SETTLING --> UNKNOWN: settle outcome unknown
  SETTLING --> ACQUIRING: customer payment confirmed
  UNKNOWN --> ACQUIRING: reconcile: confirmed, holds valid
  UNKNOWN --> REFUND_DUE: reconcile: confirmed, holds lost
  UNKNOWN --> EXPIRED: reconcile: absent past lastValid round
  ACQUIRING --> ACTIVE: every component observed ACTIVE, every payment confirmed
  ACQUIRING --> REFUND_DUE: a component failed definitively
  ACTIVE --> DEGRADED: a component observed not ACTIVE before composite expiry
  DEGRADED --> REFUND_DUE: failurePolicy owes a refund
  ACTIVE --> ENDED: release or expiry
  DEGRADED --> ENDED: release or expiry
  REFUND_DUE --> REFUND_PENDING: refund signed, submitted
  REFUND_PENDING --> REFUNDED: refund txid confirmed on chain
  REFUND_PENDING --> REFUND_DUE: reconcile: absent past lastValid round (new refund intent, owner-approved)
```
`REFUND_DUE` and `REFUND_PENDING` are reported as **owed**. Only a confirmed refund txid produces `REFUNDED` (F6).

## 7. Settlement and financial safety

### 7.1 Strategy boundary (layer C)
A settlement strategy has exactly three responsibilities:
1. Turn a confirmed customer payment into **component payment obligations**.
2. Report each obligation's state.
3. State the **refund liability** owed to the customer under each failure.

The engine does not know how obligations are paid. There is one implementation in the MVP (back-to-back), and the interface is only as wide as the engine needs.

| Strategy | Status | Origin |
|---|---|---|
| Back-to-back (principal) | **MVP** | new |
| Pool split (one payment, many payees) | Future. Needs a multi-payee x402 scheme or a split contract; payment atomicity would still not give reservation atomicity | `PoolRegistry`, `SplitLib` |
| Deferred settlement window | Future | metering-chain |

### 7.2 Money edges (demo)
| Edge | USDC |
|---|---:|
| Customer → Composite Provider (revenue account) | 0.20 |
| Composite Provider (payer account) → Venue | 0.06 |
| → AV | 0.04 |
| → Livestream | 0.05 |
| Gross margin before fees and failures | 0.05 |

**Principal risk example:** the livestream activation fails after the customer has paid.
- The customer is owed **0.20**.
- Venue and AV are paid **0.10**, with refund policy none.
- The Composite Provider absorbs 0.10 plus fees.

### 7.3 Shared financial authority and refund solvency
**One spending authority per Composite Provider:**
- one exposure ledger under one lock, which is the single serialized decision point for every component payment and refund;
- credential stores remain one per component provider (P20, 005.2.1).

The existing payment journal is provider-bound [V], so the provider-wide exposure ledger is new (Task 008.1, M16).

**Account model (M17):**
- **Revenue account**: receives customer payments. Its balance is **never** counted as spendable or refundable liquidity. Moving revenue into working capital is an explicit, owner-run step outside the request path. Receiving funds in one account does not fund another.
- **Payer account**: the only spending key. It pays components **and** refunds, from owner-funded working capital `W`.

**Exposure**, the sum of:
- `E_out`: component payments authorized, signing, signed, submitted, unknown or confirmed for composites not yet ended, plus abandoned or ambiguous payments **whose exposure has not been released by evidence** (A3, Task 005.4.1);
- `R_res`: refund reservations, the full price `P` of every composite whose customer payment is in flight or confirmed and which is not yet `ACTIVE`;
- `R_due`: owed refunds (`REFUND_DUE`, `REFUND_PENDING`).

**Preflight**, inside the exposure lock, before customer verify/settle:
```
E_out + R_res + R_due + Σc_new + P_new ≤ W − feeReserve
```
together with the per-payment cap, the per-composite cap (`Σc ≤ P`) and the global cap. A failed preflight returns `409 INSUFFICIENT_LIQUIDITY` before the customer pays.

**No double counting:** `Σc_new` and `P_new` are reserved separately against `W`, because in the worst case the provider has paid the first components and also owes the full refund.
- `P_new` is released when the composite becomes `ACTIVE`.
- `R_due` is released when a refund is confirmed.
- Realized component spend leaves exposure only after `W` is re-measured (owner step).

**Revenue binding (F2):** a component payment must name a composite rental whose customer payment is confirmed on-chain, and Σ authorized for it must be ≤ Σc of its manifest.

## 8. Invariants
Existing invariants I1–I6, P20, P21, P24 and P27 remain in force on every edge. The revised composite invariants:

| ID | Invariant |
|---|---|
| **B1 Backed activation** | `ACTIVE` only if every component was observed `ACTIVE` with this provider as renter and every component payment is confirmed. |
| **B2 No unbacked sale** | A composite reservation exists only if all component holds exist; a refusal moves no money. |
| **B3 Never usable while unknown** | No composite access token while any component payment or activation is unknown. |
| **N3 Hold nesting** | composite `holdUntil ≤ min(component holdUntil) − (component settleSafety + activation budget)`. |
| **N4 Time nesting** | composite `exclusiveUntil ≤ min(component exclusiveUntil) − skew`, after activation and every renewal; transitive across levels. |
| **M1 Manifest immutability** | One id ↔ one canonical manifest; quotes, reservations and rentals bind the id; a change means a new id. |
| **M2 Price coverage** | price ≥ Σ component quotes; integer base units (BigInt) only. |
| **R1 No self-reference** | A manifest never contains its own provider id; component ids are unique. |
| **R2 Bounded depth and size** | depth ≤ `MAX_DEPTH`, components ≤ `MAX_COMPONENTS`, leaves ≤ `MAX_LEAVES` (declared paths + hop guard). |
| **R3 Cooperative cycle rejection** | A path containing the receiver's id is refused (scope: cooperating composites). |
| **F1 Shared authority** | All component payments and refunds of one Composite Provider are decided at one serialized point against one exposure ledger. |
| **F2 Revenue binding** | A component payment requires a confirmed customer payment for that composite rental; Σ per rental ≤ Σc. |
| **F3 Exposure persistence** | Unknown, ambiguous and abandoned payments count until evidence releases them. |
| **F4 Refund solvency preflight** | Customer settlement starts only if the §7.3 inequality holds. |
| **F5 No double counting** | Each unit of `W` backs at most one obligation. |
| **F6 Truthful refunds** | `REFUNDED` only with a confirmed refund txid. |
| **K1 Compensation is an obligation** | Every hold or rental to release is recorded before the attempt and cleared only when the release is verified; it survives crashes. |
| **K2 Release propagation** | Composite release or expiry creates release obligations for all components; idempotent. |
| **K3 Component idempotency** | Retries reuse the original component reservation, renterKey and payment intent; never re-reserve or re-pay for the same composite rental. |
| **O1 Observation-based routing** | Route only if the composite entitlement is valid and the component was observed `ACTIVE` within `OBS_WINDOW`; otherwise fail closed. |
| **P1 Provider independence** | Primitive providers need no change and learn nothing about the customer; component credentials never leave the Composite Provider; the customer's token never reaches a component. |
| **E1 Evidence linkage** | Every `ACTIVE`/`ENDED` composite lists component rental ids and txids; each is a confirmed USDC payment to that component's `payTo` of the quoted amount. |

### 8.4 Observation window and remaining races
- **Before routing:**
  1. the composite token is checked live (as in P15);
  2. the component state comes from an observation (`GET /rentals/{id}` with the component renterKey) no older than `OBS_WINDOW` (MVP: fresh per operation);
  3. the call goes to the component device with the component token, and that device checks the token **live** with its own provider [V P15].
- **Fail closed:** if the component is unobservable, the result is `503 COMPONENT_UNVERIFIED`. If it is observed not `ACTIVE`, the result is `409 COMPONENT_NOT_ACTIVE` and the composite moves to `DEGRADED`. Reconciliation is scheduled in both cases.
- **Remaining races, stated:**
  1. A component can end between the observation and the device call. The device's live check refuses the call, so there is no unauthorized use, but the customer can see a late failure.
  2. Provider clocks differ; the skew margin in N4 covers this.
  3. Degradation is detected on use or during reconciliation; providers do not push it.

## 9. Failure handling
| # | Case | Outcome | Money |
|---|---|---|---|
| 1 | Component unavailable at reserve | `409 COMPONENT_UNAVAILABLE`; release obligations (K1) | none |
| 2 | Component holds expire before customer settlement | pre-settlement check refuses | none |
| 3 | Customer payment unknown | `UNKNOWN`; holds kept; reconcile by txid | chain decides |
| 4 | A component fails after customer payment | `REFUND_DUE` (full price); release remaining components; provider absorbs paid ones | refund owed |
| 5 | A component payment unknown | `ACQUIRING`; reconcile; never re-sign; exposure kept (F3) | chain decides |
| 6 | Crash after paying the first component | Recovery resumes from the composition journal (K3) | no double payment |
| 7 | Two processes recover the same composite | One lock holder resumes; the other reports pending | — |
| 8 | Component unavailable during use | `DEGRADED`; fail closed (O1); refund per `failurePolicy` | possibly owed |
| 9 | Release propagation partially fails | Obligations stay open and are retried; never reported as released | none |
| 10 | Concurrent composites compete for the budget | Serialized at F1; the loser fails preflight before paying | none |
| 11 | Refund obligations exceed liquidity | Preflight (F4) refuses new sales; owed refunds stay visible | none new |
| 12 | Nested composition fails at a lower level | The lower composite refuses or degrades; the upper treats it as a component failure (cases 1, 4, 8) | per level |

## 10. Scope
**Mandatory:**
- generic composition domain and engine;
- three independent primitive providers;
- one Composite Provider (back-to-back);
- shared authority and solvency preflight;
- the twelve failure cases as mock tests;
- **depth-two integration test (mock)**;
- live TestNet: four payment edges and one zero-payment refusal (after owner approval).

**Stretch:**
- live refund txid;
- composite renewal;
- LLM-driven composition;
- live depth two.

**Out:**
- Pool split and settlement windows (strategies designed only);
- smart contracts;
- on-chain rental state;
- calendars;
- deposits;
- prorated refunds;
- automatic component substitution;
- marketplace or event UI;
- MainNet.

## 11. Demo storyline (3–4 min)
| t | Scene |
|---|---|
| 0:00 | "Agents can pay for single services. Here providers keep ownership; a composer rents from them and offers a new rental through the same protocol." Three providers, three wallets |
| 0:25 | Composite manifest (scripted): three components, price, duration, manifest id |
| 0:45 | The customer lists **one** resource on the Composite Provider with the unchanged client |
| 1:00 | Failure first: one component occupied → `409 COMPONENT_UNAVAILABLE`, other holds released, **zero signatures** |
| 1:30 | Success: three holds; the customer pays 0.20; three component payments in three provider logs; `ACTIVE` |
| 2:20 | Routed operation; the provider log shows renter = Composite Provider |
| 2:45 | `get_rental` evidence: four txids verified on-chain; rental states labeled with their attester |
| 3:05 | Release → three component releases |
| 3:20 | Depth two (mock test evidence, labeled as such): the same engine composes the Event Package with Advertising |
| 3:40 | Close: what is on-chain, what is attested, what is future (Pool split, settlement windows) |

## 12. Acceptance criteria
"Mock" means an automated test with mock settlement; "Live" means TestNet after owner approval.

| AC | Criterion | Evidence |
|---|---|---|
| AC1 | Three primitive providers with independent identity, DB, catalog, credentials, `payTo`, simulator | Mock + Live |
| AC2 | Identical `resourceId` under two providers are distinct components | Mock |
| AC3 | Composite served through the unchanged provider protocol; the unchanged customer client rents it | Mock + Live |
| AC4 | Manifest validation: duplicates, self-reference, depth, size, price coverage, immutability | Mock (007.1) |
| AC5 | Reservation refusal with release obligations and zero payments | Mock + Live |
| AC6 | Back-to-back activation: customer first, components after; never usable while unknown | Mock + Live |
| AC7 | Four confirmed TestNet edges matching the manifest (E1) | Live |
| AC8 | Observation-based routing; fail closed; `DEGRADED` | Mock |
| AC9 | Release propagation with persisted obligations | Mock + Live |
| AC10 | Shared authority: concurrent component payments to different providers cannot exceed one budget | Mock (deterministic barriers) |
| AC11 | Solvency preflight refuses an unrefundable sale; `REFUND_DUE` never shown as `REFUNDED` | Mock |
| AC12 | All twelve failure cases (§9) | Mock |
| AC13 | Depth two through the same engine and protocol: nested bounds, propagation, cycle rejection | Mock (**mandatory**); Live optional |
| AC14 | Single-provider lifecycle reserve → pay → use → release via MCP | Mock + Live (fallback demo) |

## 13. Risks
| # | Risk | Mitigation |
|---|---|---|
| R1 | Real payment path not ready (Tasks 005.5–005.6) | Dec 24 checkpoint; composite continues on labeled mock evidence |
| R2 | Deadline 2026-12-31 18:29 UTC [V hackathon-requirements]; target Dec 30 | Small PRs, gates, cut lines |
| R3 | Hold timing across tiers (≈5–6 s per settlement observed, n=2) | N3; parallel component payments; dry-run measurement |
| R4 | Unattended spending key in the Composite Provider | F1–F5; narrow TestNet policy; separate approval |
| R5 | Cycle detection depends on cooperating providers | Stated limit; holds expire; reservations move no money |
| R6 | Provider-bound journal vs provider-wide exposure ledger | New ledger (008.1); existing journals unchanged |
| R7 | Narrative overclaims (atomic, on-chain rentals, arbitrary depth) | §1 rules; product narrative |

## 14. Plan
See [`implementation-roadmap.md`](implementation-roadmap.md). Critical path: 005.4.1 → 005.5 → 005.6 (fallback demo) ‖ 007.1 → 007.3 → 007.4 → 008.1 → 008.2 → 008.3 → 009.x.

**December 24 checkpoint:** if the live payment path or the primitive MCP lifecycle is not ready, finish the single-provider live demo first, and show composition with mock evidence only.

## 15. Final review answers (revised)
1. **Innovation:** closure under composition with backed obligations. A composite is a rental of the same protocol, never sold or used beyond what is held and observed underneath.
2. **More than bundling:** bundles and pools hold nothing [V]. Here the composer is the renter of record of every component, carries the failure and refund risk, and the composite composes again (depth two, tested).
3. **Provider ownership:** primitive providers are unchanged, price and consent per rental, and are paid into their own wallets.
4. **PoolRegistry:** its membership becomes the manifest. Its split settlement is preserved as a future strategy, not discarded.
5. **Smallest convincing MVP:** three providers, one Composite Provider, the unchanged customer client, a zero-payment refusal, four live payment edges, and a depth-two mock test.
6. **Reuse:**
   - `rental-domain`, `rental-server` and `device-sim`;
   - the PR #4 payment core;
   - the secrets store and renterKey flow;
   - the customer `rental-mcp`.
7. **Biggest risk:**
   - schedule: the live payment path (Tasks 005.5–005.6);
   - architecture: the post-payment acquisition window under a shared budget (F1–F5, K3).
