# MVP Architecture & Acceptance Specification — Composable Rentals for Agents

> **Superseded (historical record).** Task 006 revision 1, kept unchanged below the title. Replaced by revision 2 (Task 006.1, approved at Gate B1): see `../mvp-architecture-spec.md` and `../mvp-architecture-decisions.md`. In particular, C1–C11 are superseded by the B/N/M/R/F/K/O/P/E invariants, and M1–M14 here are superseded by M1–M22 in revision 2.

Status: **proposal** (Task 006). Nothing in this document is implemented yet. Decisions, rejected alternatives and open questions are in [`mvp-architecture-decisions.md`](mvp-architecture-decisions.md) (IDs `M1…`).

Legend: **[V]** verified in source, article or this repo · **[P]** proposal · **[U]** unverified assumption · **[Q]** owner question

Sources read for this specification:
- The four PAYG articles (2025-12-16 article contracts, 2025-12-21 rental services, 2025-12-28 pool composition layer, 2026-01-09 private gallery demo). The 2025-12-11 "Transitioning to Web3" post is a prologue, not part of the series.
- `egpivo/payg-service-contracts@089cdd2`: `PayAsYouGoBase`, `RentalBase`, `AccessLib`, `SplitLib`, `RentalBundle`, `PoolRegistry`, `IServiceRegistry`, `IRentalRegistry`, `test/PoolRegistry.spec.md`.
- `egpivo/metering-chain` (Rust): domain spec, README.
- This repo: every document under `docs/`, the code layout of `apps/*` and `packages/*`, the Phase 0 results, and PR #4 (Tasks 005.3–005.4).

---

## 1. Product narrative

The PAYG series built up one idea in four steps:
1. **One accounting core, many access rules.** Pay-per-read, subscription and bundle all settle through `PayAsYouGoBase`.
2. **Rentals are a coordination problem, not a payment problem.** `RentalBase` adds exclusivity: "RentalBase answers what and who, not how long or how much." [V article 2]
3. **Products are compositions of services.** A Pool turns services from different registries into one purchasable product with deterministic settlement: "one checkout, many payees". [V article 3]
4. **The Private Gallery.** Art, venue and security from three providers become one package. [V article 4]

The series stopped at the point where composition became interesting. The gallery package was sold by an operator, but nobody **held** the venue: the Pool granted an access entitlement and split revenue, and the rentals underneath were never reserved (§4).

This project carried step 2 to Algorand for agents: reserve first, pay with x402, use, renew, release (Tasks 001–005).

**The MVP carries step 3 to agents, and it takes one step the original never took.** An agent that rents can also **rent out what it rented.**

> An Agency Agent rents a venue, an AV rig and a livestream service from three independent providers, each paid separately in USDC on Algorand. It then offers "Web3 Conference Package" as a new rental, under the same protocol. A Customer Agent rents that package with one x402 payment, and never talks to the venue, AV or livestream providers. Each underlying rental keeps its own provider, wallet, lifecycle and on-chain payment.

The event is the demonstration, not the product. The product is a **rental protocol that is closed under composition**: a composite rental is itself a rental, so it can be discovered, reserved, paid, used, released, and composed again.

## 2. Problem and differentiation

### 2.1 Problem
- **Pay-per-request (plain x402)** answers "did this request pay?". It cannot answer "who holds this resource until when?" This is the gap the project already closed (P1, P14).
- **Marketplaces and bundles** let a buyer purchase several services at once, but they treat providers as passive payees. The bundle seller never takes on the providers' obligations, so nothing guarantees that the bundled resources are actually held for the buyer. The original `RentalBundle` and `PoolRegistry` have exactly this gap (§4.2).
- **Agents that assemble services** for other agents need to be **intermediaries with obligations**: they hold real rentals, carry the risk when one fails, and sell a new rental on their own terms.

### 2.2 What is new, and what is not
| Not the innovation | Why |
|---|---|
| x402 payments on Algorand | Mandatory for the track, and crowded (`hackathon-requirements.md`) |
| An MCP interface for agents | Commodity |
| Spending limits | Crowded (MandateGuard, Spend Policy Engine, Sachet) |
| One checkout for several services | The original Pool already did this on EVM, and TrustMesh claims atomic multi-payment groups |

| The innovation | Evidence it will show |
|---|---|
| **Closure under composition**: a composite rental speaks the same protocol as a primitive rental, so the Customer Agent uses the unchanged client | The customer's MCP has no composite-specific code |
| **The composer is a renter, not a payee router**: it holds real, exclusive, time-bounded rentals from independent providers, and its offer is backed by them | Three provider rentals with the agency as renter, each with its own TestNet payment |
| **Backed-offer invariants**: a composite cannot be sold or extended beyond what is actually held underneath | Composite `until ≤ min(component until)`; a composite reservation fails, with zero payments, when one component is unavailable |
| **Verifiable back-to-back settlement without custody of other providers' keys** | The customer can verify on-chain that the agency paid each provider; each provider's rental state remains provider-attested |

## 3. Architecture overview

### 3.1 Roles
| Role | Identity / wallet | Runs | Exists today? |
|---|---|---|---|
| **Primitive provider** ×3 (venue, AV, livestream) | Own `payTo` address; own secrets | `rental-server` + `device-sim`, one instance each | Yes, single-instance [V]. Needs per-instance catalog config |
| **Agency** (composite provider and renter) | Two roles: `payTo` (revenue) and a payer session account (spend) | **New** `agency-server`: the provider-facing `rental-server` HTTP surface for the composite, plus the agent-side payment core used as a client of the three providers | No |
| **Agency Agent** (LLM) | None of its own; uses the agency's tools | Claude Code + MCP: discovers providers, collects quotes, publishes the composite manifest | Discovery tools exist [V]; publishing is new |
| **Customer Agent** (LLM) | Own payer session account | Claude Code + the existing `rental-mcp`, pointed at the agency's URL | Read and reserve tools exist; activate, operate and release are not yet implemented (Phase 2) |

### 3.2 Layers (state ownership)
| Layer | What it holds | Authority | Verifiable by a third party? |
|---|---|---|---|
| **On-chain payment evidence** | USDC `axfer` per activation or renewal: customer → agency, agency → each provider | Algorand | **Yes**: txid, amount, asset, sender, receiver, confirmed round |
| **Provider-managed rental state** | Each provider's `rentals` row: HELD/ACTIVE/ENDED, `exclusiveUntil`, renter = agency | Each provider's DB | No: provider-attested (P3, P22) |
| **Composite rental state** | The agency's composite row and the **composition record** binding it to component rental IDs and txids | Agency DB | No: agency-attested. Components' payments are verifiable |
| **Agent-side state** | renterKeys, payment journal, signing claims, policy snapshots | Each agent's MCP (customer) / agency payment core | No: local |
| **Composition and orchestration logic** | Which components, which order, when to compensate | Agency service (deterministic code); the LLM only decides *what* to compose | — |

There is **no atomicity** across layers. A composite rental is **serialized, idempotent and reconcilable**, never atomic. Nothing about rental state is on-chain.

### 3.3 Component view
```mermaid
flowchart LR
  subgraph Cust[Customer machine]
    CA[Customer Agent] -->|MCP| CM[rental-mcp, unchanged]
  end
  subgraph Agency[Agency]
    AA[Agency Agent LLM] -->|MCP: discover, quote, publish| AS
    AS[agency-server\nprovider facade for the composite\n+ composition orchestrator\n+ composition journal]
    AS --> APC[agent-side payment core\nPaymentCoordinator + GuardedSigner\nreused from PR #4]
    AS --> AG[access gateway\nproxies operations to components]
  end
  subgraph P1[Venue provider]
    V[rental-server] --- VD[device-sim venue]
  end
  subgraph P2[AV provider]
    AV[rental-server] --- AVD[device-sim av]
  end
  subgraph P3[Livestream provider]
    L[rental-server] --- LD[device-sim stream]
  end
  CM -->|HTTP + x402, pays agency payTo| AS
  APC -->|HTTP + x402, pays each provider payTo| V & AV & L
  AG -->|Bearer component accessToken| VD & AVD & LD
  V & AV & L & AS -->|verify, settle| F[x402 facilitator]
  F --> C[(Algorand TestNet USDC)]
```

## 4. Component and protocol mapping

### 4.1 Mapping table
| Existing concept | Existing implementation [V] | Algorand MVP implementation [P] | Reuse / New |
|---|---|---|---|
| **PAYG Core** | `PayAsYouGoBase`: `Service{price, provider, usageCount, exists}`, `earnings` ledger, pull `withdraw`, push refund of overpay | Per-provider catalog and pricing in `rental-server`; x402 pays `payTo` directly, so no ledger or withdraw. Exact amounts mean no overpay refunds | **Reuse** concept (done in Phase 1); ledger dropped |
| **RentalBase** | `Rental{exclusive, available}`, `currentRenter`, `exclusiveUntil`, lazy expiry in `_rentalAvailable` | `rental-domain` `isOccupied`, one occupying row (I1), strict `<` | **Reuse as is** (Phase 1). The composite gets the same semantics |
| **AccessLib** | `computeExpiry` (extend from max(now, current)), `isValid` | `computeExpiry` (TS), `hasAccess` strict `<` | **Reuse as is**. Composite renewal reuses it, bounded by components (C4) |
| **SplitLib** | `mulDiv` weighted split, remainder to first member; `sum + remainder == net` | `splits()` is ported but unused [V domain model §1] | **Not used in MVP.** Back-to-back settlement replaces splitting (§7). Kept for a future pool checkout |
| **RentalBundle** | One registry, equal split, `bundleAccessExpiry`; **does not lock member rentals**; credits providers inside the bundle contract | Not ported as such. Superseded by the composite, which does lock members (by holding real rentals) | **Replaced** (concept fixed) |
| **PoolRegistry** | Cross-registry members `(registry, serviceId)`, weights, operator fee, pause, `purchasePool` = one payment → fee + split credits + access expiry, `MAX_MEMBERS_PER_POOL = 25`; is itself a `PayAsYouGoBase`, so it implements `IServiceRegistry` | Not ported in the MVP. Its **membership manifest** idea becomes the composition manifest (component = `(providerUrl, resourceId)`, the analogue of `memberKey = H(registry, serviceId)`); its **settlement** is deferred | **Adapt** (manifest); **defer** (split checkout) |
| **IServiceRegistry / IPoolAccess** | `getService → (price, provider, exists)`; `hasPoolAccess(user, poolId)` | The provider HTTP protocol (`GET /resources/:id`, reserve, activate, introspect) is the registry interface. Customer access to the composite = composite `accessToken`, checked by the agency gateway | **Reuse** (the HTTP surface is the interface) |
| **Cross-registry composition** | Same `serviceId` in different registries is distinct (`test_crossRegistry_*`) | Components identified by `(providerUrl, resourceId)`; providers are independent servers with independent wallets | **Adapt** |
| **Rentals of Rentals** | **Not present.** Pools and bundles never take a rental; providers are passive payees. Closure exists only for settlement: a pool registry could be listed as a member of another pool via `IServiceRegistry`, which is untested [V by reading; untested] | Agency = renter of components + provider of the composite under the same protocol | **New** (core of the MVP) |
| **MCP agent interface** | `rental-mcp`: `list_resources`, `get_resource`, `get_rental`, `reserve_resource` (gated) [V]; activate, renew, release and `operate_device` not implemented | Customer uses the same tools against the agency. Agency Agent uses discovery tools against three providers, plus one new tool to publish a composite (§6.1) | **Reuse**; Phase 2 tools are a **prerequisite** |
| **x402 settlement** | Provider-side manual facilitator settlement, txid claim, reconciler [V Phase 1]; agent-side intent → policy → GuardedSigner → journal, never re-sign (PR #4, mock signer only) | Unchanged on every edge. The agency uses the same agent-side core as a client and the same provider-side flow as a server | **Reuse**; **a production signer is a prerequisite** |
| *(Rust)* metering-chain | Deterministic metering, settlement windows (propose → finalize → claim → pay), disputes, capability-proof delegation | Not used at runtime. Its settlement-window model is the reference for a future deferred split (M6); its delegation model is a reference for future access delegation | **Reference only** |

### 4.2 RentalBundle vs Pool vs Rentals of Rentals
| | RentalBundle [V] | Pool composition [V] | Rentals of Rentals [P] |
|---|---|---|---|
| Who sells | Bundle creator | Pool operator | Agency (composite provider) |
| What the buyer gets | Bundle access expiry | Pool access expiry; modules *may* gate on `hasPoolAccess` | A rental: exclusive, time-bounded, with an access token |
| Are underlying resources held? | **No** (`currentRenter` untouched) | **No** (the pool never calls rental logic, by design) | **Yes**: the agency is the renter of record of each component |
| Provider consent | Implicit (rental listed in the registry) | **None per purchase**: the operator adds members | **Explicit per rental**: each provider accepts the agency's reservation and payment through its normal lifecycle |
| Money flow | One payment → equal split credited in the bundle contract | One payment → operator fee + weighted split, credited atomically | Customer → agency (one payment); agency → each provider (one payment each). **Two-tier settlement, not a split** |
| Atomicity | Payment + split atomic (EVM) | Payment + split + access atomic (EVM) | **None.** Serialized, idempotent, reconcilable |
| Pricing | Bundle price | Pool price; weights | Agency's own price (Σ component quotes + margin); providers set their own prices |
| Who carries failure risk | Nobody (no resource is held) | Nobody (no resource is held) | **The agency**: it owes the customer a backed rental or a refund |
| Composable again? | No | In principle, via `IServiceRegistry` (untested) | **Yes, by construction**: the composite is a resource in the same protocol |

**How they should interact.** A Pool is the right abstraction when the seller is a **revenue router** for co-equal providers who agree to a split. A composite is the right abstraction when the seller is a **principal** that takes on obligations. They compose: in a future version a composite component could be a pool-style co-op of providers, and the agency could settle its component payments through a pool-style split instead of N separate payments (M6). They should not be merged into one concept in the MVP.

## 5. Rental composition model

### 5.1 Entities [P]
```ts
CompositeResource {                     // listed by the agency like any Resource
  resourceId: "event-pkg-web3conf"
  type: "composite"
  exclusive: true
  pricing: [{ durationSec, amount }]    // agency's price, ≥ Σ component quotes (C9)
  payTo: <agency revenue address>
  holdSec                               // < min(component holdSec) − agency activation budget (C3)
  refundPolicy: "none-after-release"; failurePolicy: "full-refund-if-unbacked"
  operations: ["venue.open", "av.check", "stream.start", …]   // routed to components
  manifestHash                          // H(canonical CompositionManifest)
}

CompositionManifest {                   // the Pool membership idea, adapted
  version, compositeId
  components: [{ key: H(providerUrl, resourceId), providerUrl, resourceId,
                 durationSec, quotedAmount, payTo, role: "venue" | "av" | "stream" }]
  // no weights: each provider is paid its own quote, not a share
}

CompositeRental {                       // agency DB; same lifecycle states as Rental
  rentalId, compositeId, manifestHash, renter: customer, state, holdUntil, exclusiveUntil
  components: [{ key, componentRentalId, state, holdUntil, exclusiveUntil,
                 paymentTxId?, renterKeyRef, accessTokenRef }]   // raw secrets stay in the agency's secrets store
  customerPaymentTxId?, refundTxId?
}
```

### 5.2 Rules
1. **A composite is a resource.** It uses the same endpoints, states, error codes and x402 requirements as a primitive resource. The customer's client must not need to know it is composite. This is the closure property.
2. **Components are rentals held by the agency.** The agency reserves and activates each component through the provider's normal API with its own client-generated renterKey (Task 005.1) and its own payer account. Providers see an ordinary renter.
3. **The manifest is fixed per composite version.** Changing a component or price is a new `manifestHash`. Quotes and reservations bind the hash (as the payment intent binds the quote).
4. **The LLM chooses, the code commits.** The Agency Agent picks providers and publishes the manifest. Every money-moving step afterwards runs in the agency service, because customer payments arrive when the LLM is not in the loop.

## 6. Rentals of Rentals lifecycle

### 6.1 Phase 0 — Compose (Agency Agent, no money)
1. `list_resources` / `get_resource` against each provider (three provider URLs) → quotes, hold times, refund policies.
2. The Agency Agent selects one component per role and calls the new `publish_composite(manifest, price, durationSec)` tool. The agency service checks that every component exists and is `available` now, that the price covers Σ quotes (C9) and that the durations are feasible (C3, C4), then lists the composite.

### 6.2 Phase 1 — Reserve composite (customer; holds only, no money anywhere)
```
Customer ──POST /rentals {event-pkg}──▶ Agency
Agency: lock composite row (CAS, like I1)
Agency ──POST /rentals──▶ Venue, AV, Stream     (in parallel, each with its own renterKey)
  all three 201  → composite HELD, holdUntil = min(component holdUntil) − budget
  any one 409    → release the other holds (free), composite NOT created → 409 COMPONENT_UNAVAILABLE
Agency ──201 {rentalId, amount, holdUntil}──▶ Customer
```
"Losers never pay" generalizes: a composite that cannot be backed is refused **before** the customer pays and before the agency pays anyone.

### 6.3 Phase 2 — Activate composite (the only window with risk)
```
Customer ──activate + PAYMENT-SIGNATURE──▶ Agency
Agency: verify → txid claim → pre-settlement check: every component still HELD and
        now < min(component holdUntil) − settleSafety − agency budget
Agency: settle the customer payment (customer → agency, on-chain)
Agency → each component: activate (agency → provider, x402, three payments)
  all ACTIVE   → composite ACTIVE, exclusiveUntil = min(component exclusiveUntil) − skew (C4)
                 issue the composite accessToken
  any FAILED definitively (component never paid) → release the others' holds, or release and keep the paid ones (see §9),
                 composite REFUND_DUE (customer is owed the full amount)
  any UNKNOWN  → composite stays SETTLING/UNKNOWN; reconcile by txid; never re-sign (P27)
```
Ordering decision (M4): **customer settles first, then the agency pays the components.** The agency never pays for a component that no customer has paid for. The cost is that the agency must refund the customer if a component fails after the customer paid.

### 6.4 Phase 3 — Use
- The customer calls `operate_device(rentalId, "stream.start")` against the agency.
- The agency gateway checks the composite token (live, like P15), maps the operation to its component, and calls that component's device with **the agency's** component accessToken.
- The customer never sees a component token. The component providers never see the customer.

### 6.5 Phase 4 — End
- **Release** (customer): composite → ENDED; the agency releases every component (idempotent per P24). No refund (P17 propagates).
- **Expiry:** the composite expires at its own `exclusiveUntil`, which is ≤ every component's. Components expire on their providers' clocks; the agency releases them early or lets them lapse.
- **Renewal** (stretch, §10): quote = Σ component renewal quotes + margin. Order: customer pays → agency renews every component → composite extends to `min(new component untils)`. A partial renewal failure extends only as far as min allows and refunds the difference (C6).

### 6.6 Composite state machine
```mermaid
stateDiagram-v2
  [*] --> HELD: all component holds acquired
  [*] --> REFUSED: any component unavailable (other holds released, nothing paid)
  HELD --> EXPIRED: hold lapses (component holds released)
  HELD --> SETTLING: customer payment verified, txid claimed
  SETTLING --> HELD: customer settle failed definitively
  SETTLING --> ACQUIRING: customer payment confirmed
  SETTLING --> UNKNOWN: customer settle timeout
  UNKNOWN --> ACQUIRING: reconcile: confirmed, holds valid
  UNKNOWN --> REFUND_DUE: reconcile: confirmed, holds lost
  UNKNOWN --> EXPIRED: reconcile: absent after lastValid
  ACQUIRING --> ACTIVE: every component ACTIVE
  ACQUIRING --> ACQUIRING: component payment unknown (reconcile; never re-sign)
  ACQUIRING --> REFUND_DUE: a component failed definitively
  ACTIVE --> ENDED: release or now ≥ exclusiveUntil (components released)
  ACTIVE --> DEGRADED: a component ended or revoked early
  DEGRADED --> REFUND_DUE: policy: partial refund owed
  REFUND_DUE --> REFUNDED: refund axfer confirmed
```
`ACQUIRING` and `DEGRADED` are the only states that do not exist for primitive rentals. The customer sees `SETTLING` for `ACQUIRING` (202, poll), so the client needs no change.

## 7. Payment and settlement flow

### 7.1 Money edges (demo prices, illustrative)
| Edge | Payer → payee | Amount | Mechanism | Evidence |
|---|---|---|---|---|
| E0 | Customer → agency | 0.20 USDC | x402, manual facilitator settlement at the agency | TestNet txid |
| E1 | Agency → venue | 0.06 | x402, the agency's payment core (intent, policy, GuardedSigner, journal) | TestNet txid |
| E2 | Agency → AV | 0.04 | same | TestNet txid |
| E3 | Agency → livestream | 0.05 | same | TestNet txid |
| (E4) | Agency → customer refund | ≤ E0 | provider-signed `axfer`, recorded (P18) | TestNet txid |

The margin is 0.05 USDC (E0 − ΣE1..E3). Current policy values (perTx 0.05, session 0.20, P9) must be revisited for both the customer and the agency (M10).

### 7.2 Single-payment checkout: preserved, adapted or deferred?
The original Pool's defining property was **one payment, many payees, deterministic split, atomic** [V article 3]. On Algorand with x402 and independent provider wallets:
- **Preserved for the customer**: the customer makes exactly one payment (E0) for the whole package.
- **Not preserved for the providers**: they do not receive shares of E0. The agency pays each one its own quote in a separate payment. This is **back-to-back settlement**, the model of a principal (a reseller), not of a revenue router.
- **Deferred**: a split checkout in which one customer payment reaches every provider. Two forms are possible later, and neither is verified:
  1. An atomic Algorand group with N `axfer`s, one per provider. This needs a custom x402 scheme or a facilitator that accepts multi-payee groups [U], and each provider must verify its own leg. Payment atomicity would still not give reservation atomicity.
  2. A deferred split: the agency receives E0 and pays out by `SplitLib` weights in a settlement window, as in metering-chain's propose → finalize → pay.

**Architectural consequences of not preserving the split** (stated, not hidden):
| Lost | Gained |
|---|---|
| The trustless, atomic, deterministic revenue split | Providers are paid at their own price, under their own lifecycle and consent; no provider joins a pool it never agreed to |
| The customer's guarantee that the providers got paid | The customer can **verify** on-chain that E1–E3 happened, because the composite record lists the component txids (attested link, verifiable payments) |
| Operator fee transparency (a bps on-chain) | An explicit margin, visible as E0 − ΣE1..E3 |
| — | **The agency carries risk** (it must refund if a component fails), which is the economic meaning of "rental of rentals" |
| No custody (EVM ledger) | Brief custody: E0 sits in the agency's account. Acceptable for a principal, not for a router; documented |

## 8. Security boundaries

### 8.1 Existing invariants and how they apply
| Invariant [V] | Primitive edge (provider ↔ agency) | Composite edge (agency ↔ customer) |
|---|---|---|
| Client-generated renterKey (005.1) | Agency generates one per component reservation, persisted before sending | Customer's MCP does the same toward the agency, unchanged |
| End-to-end idempotency | Component reserve, activate and release keyed per component; `UNIQUE(txid)` at each provider | Composite reserve keyed by the customer's idempotencyKey; each composite step retried with the **same** component keys (C8) |
| Provider-bound secrets (005.2.1) | Agency keeps **one secrets home per provider** | Customer's MCP is bound to the agency URL |
| Cross-process locking | Agency's component secrets store and payment journal use the existing locks | Composite row CAS (I1 analogue) |
| Payment journal, GuardedSigner, policy, never re-sign (PR #4) | **Applies to the agency's spending unchanged**; the agency is an agent | Applies to the customer unchanged |
| Chain-evidence reconciliation | Each provider reconciles E1–E3; the agency's journal recovers by txid | Agency reconciles E0 |
| Idempotent release (P24) | Component release | Composite release fans out; a repeat returns the stored result |
| Renewal extends, never shortens (I5) | Component renewal | Composite renewal extends to min(component untils) |
| Strict `<` access boundaries | yes | yes, plus composite `until ≤ min(component until)` |

### 8.2 New invariants for composites
| ID | Invariant |
|---|---|
| **C1 Backed offer** | A composite rental is `ACTIVE` only while every component is `ACTIVE` with the agency as renter. |
| **C2 No unbacked sale** | A composite reservation exists only if every component hold exists. A missing hold means no reservation and no payment anywhere. |
| **C3 Hold nesting** | composite `holdUntil` ≤ min(component `holdUntil`) − (component `settleSafetySec` + agency activation budget). With 90 s holds and a 15 s safety margin [V], the composite hold must be ≤ about 45 s [P]. |
| **C4 Time nesting** | composite `exclusiveUntil` ≤ min(component `exclusiveUntil`) − clock-skew margin, at activation and after every renewal. |
| **C5 Spend only against revenue** | The agency's payment core authorizes a component payment only when it is bound to a composite rental whose customer payment is confirmed, and Σ component payments for that rental ≤ the customer payment (a new policy dimension, enforced at the linearization point). |
| **C6 No silent shortfall** | If a component fails after the customer paid, the composite becomes `REFUND_DUE` (or `DEGRADED` with a recorded partial refund). It never stays `ACTIVE` with a missing component. |
| **C7 Secret isolation** | Component renterKeys and accessTokens never leave the agency; the customer's composite token is never sent to a provider. |
| **C8 Component idempotency** | Retrying any composite step reuses the original component reservation, renterKey and payment intent. The agency never re-reserves or re-pays a component for the same composite rental. |
| **C9 Price coverage** | composite price ≥ Σ component quotes at publication; a quote that changes later invalidates the manifest. |
| **C10 Release propagation** | A composite release or expiry leads to release of every component within one reconciler pass; component releases are idempotent. |
| **C11 Evidence linkage** | Every `ACTIVE`/`ENDED` composite lists each component's rentalId and payment txid; each txid is a confirmed USDC payment from the agency to that component's `payTo` of the quoted amount. |

### 8.3 Trust model (what each party must trust)
- **Customer** trusts the agency for delivery and refunds (as with any provider). It does **not** have to trust the agency's claim that the providers were paid, because E1–E3 are verifiable.
- **Providers** trust nothing new. The agency is an ordinary renter.
- **Agency** trusts each provider for its own rental state, as any renter does (P22).

## 9. Failure handling
| Case | Phase | Outcome | Money |
|---|---|---|---|
| F1 One component occupied or unavailable at reserve | 1 | Other holds released; `409 COMPONENT_UNAVAILABLE` naming the role, not the provider's internals | **None moves** |
| F2 A component hold lapses before the customer pays | 1–2 | Pre-settlement check refuses (`HOLD_EXPIRED`); customer never settles | None |
| F3 Customer payment fails | 2 | Composite back to `HELD` (holds intact until they lapse) | None |
| F4 Customer payment unknown | 2 | Composite `UNKNOWN`, holds kept; reconcile E0 by txid | Unknown, resolved by chain |
| F5 A component activation fails definitively after E0 | 2 | Composite `REFUND_DUE`. Already-active components: release them (agency absorbs their cost) or keep them as inventory (M8). Customer refunded E0 in full | E4 = E0 |
| F6 A component payment unknown | 2 | Composite `ACQUIRING` (customer sees 202). The agency reconciles by txid; no re-signing (P27). If it is eventually absent after `lastValid`: F5 | Resolved by chain |
| F7 Provider failure during use (device down, provider ends rental early) | 4 | Composite `DEGRADED`; prorated refund policy is out of MVP. MVP: the customer is told and refunded per the declared `failurePolicy` | Manual refund in MVP |
| F8 Composite release | 5 | Components released (fan-out, idempotent) | None |
| F9 Composite renewal partially fails | 5 | Extend to min; refund the uncovered part | Partial refund (stretch) |
| F10 Agency crash mid-acquisition | 2 | On restart, the composition journal resumes: components with persisted reservations and payment intents are recovered, never re-created (C8) | Recovered |

**Refund responsibility** sits with the party that took the payment: the agency refunds the customer (E4). Providers never refund the customer, and the agency's claim against a provider follows that provider's own `refundPolicy` (none in the MVP). This is the principal model, and the demo states it explicitly.

## 10. MVP scope and exclusions

**In (mandatory):**
- Three primitive providers, each a separate `rental-server` and `device-sim` process with its own `payTo`, own catalog entry and own database.
- An agency service exposing one composite resource with a fixed manifest of three components.
- Composite reserve (all holds or none), activate (customer pays first, then three component payments), use (gateway to one component operation per role), release (fan-out).
- The F1 failure scenario live; F5 shown with a mock facilitator in tests (and live only if time allows).
- Real TestNet USDC for E0–E3.
- Customer Agent using the unchanged `rental-mcp`.

**Stretch (in priority order):**
1. F5 live on TestNet with a real refund txid (E4).
2. Agency Agent (LLM) performing discovery and publishing the manifest live; otherwise the manifest is published from a script and the LLM only narrates discovery.
3. Composite renewal (C4, F9).
4. A second-level composite (a composite containing the event package), to prove closure to depth 2.

**Out:**
- Pool split checkout and multi-payee atomic groups (M6).
- Any smart contract, on-chain rental registry or on-chain composite state.
- Deposits, prorated refunds, dispute resolution, calendars and future bookings (as in the original: "exclusivity now, not reservations later" [V article 2]).
- A marketplace UI. The demo uses terminals plus a provider event-log panel.
- Dynamic re-composition (substituting a failed component automatically).
- MainNet.

## 11. Demo storyline (3–4 minutes)

Screen layout: Customer Agent terminal (left) · Agency Agent terminal (right) · bottom strip with four event logs (agency, venue, AV, stream) · explorer pop-overs.

| t | Scene | Shows (criteria §12) |
|---|---|---|
| 0:00–0:20 | One line: "Agents can pay per call. Here, an agent rents three services from independent providers and rents the result out again." Show the three providers with three different `payTo` addresses | AC1, AC2 |
| 0:20–0:55 | Agency Agent: discover three providers, read quotes, publish "Web3 Conference Package" (0.20 USDC / 10 min, three components) | AC3, AC4 |
| 0:55–1:10 | Customer Agent: `list_resources` on the agency sees **one** resource; `get_resource` shows price, refund policy and that it is composite | AC5 |
| 1:10–1:40 | **Failure first**: the livestream is occupied by someone else. Customer `reserve_resource` → `409 COMPONENT_UNAVAILABLE (stream)`. Venue and AV logs show hold then release. **Zero signatures** in both journals | AC9 |
| 1:40–2:30 | Livestream freed. Customer reserves (three holds appear in three logs) → activates: E0 to the agency, then E1, E2, E3 appear in three different provider logs → composite `ACTIVE until …` | AC6, AC7 |
| 2:30–3:00 | Customer `operate_device("stream.start")` → served by the livestream provider through the gateway; the stream log shows renter = **agency**, not the customer. A direct call to the stream device with the composite token → `401` | AC8 |
| 3:00–3:30 | Customer `get_rental` → composite record with four txids; the customer's MCP verifies all four on-chain (amounts, receivers). Release → three component releases appear | AC7, AC8, AC10 |
| 3:30–3:50 | Closing: "Three providers, three wallets, three independent rentals. One package, one payment, rented again under the same protocol. Payments on-chain; rental state attested by whoever owns it." | — |

## 12. Detailed acceptance criteria
Mandatory unless marked **(S)** stretch. "Test" means an automated test with mocks; "Live" means demonstrated on TestNet.

| AC | Criterion | Verification |
|---|---|---|
| **AC1** Independent identities | Three providers run as separate processes with separate databases, catalogs and secrets; no shared state. | Test + Live |
| **AC2** Independent wallets | Three distinct `payTo` addresses, each opted in to USDC; the agency's revenue and payer addresses differ from all three. | Live (addresses shown) |
| **AC3** Discovery and quotes | The Agency Agent obtains each component's price, duration, hold and refund policy through the provider protocol (not hard-coded). | Live; scripted fallback allowed **(S for LLM-driven)** |
| **AC4** Composition of ≥3 | The manifest has exactly three components from three providers; publishing fails if any component is missing or unavailable, or if the price < Σ quotes (C9). | Test |
| **AC5** Composite exposed | `GET /resources` on the agency returns the composite with the same schema as a primitive resource. The **unchanged** customer `rental-mcp` lists, reserves and activates it. | Test (schema conformance with the existing client test suite) + Live |
| **AC6** Second agent rents it | The Customer Agent, with its own session account and journal, reaches composite `ACTIVE`, holding an `accessTokenRef`. | Live |
| **AC7** TestNet evidence | E0 (customer → agency) and E1–E3 (agency → each provider) are confirmed TestNet USDC transfers; the README lists four explorer links; amounts and receivers match the manifest (C11). | Live + script that checks via the indexer |
| **AC8** Lifecycle and access | Composite token works only through the agency gateway and only while `ACTIVE`; each provider shows the agency as renter; release ends the composite and all three components; a later operation → `403 RENTAL_NOT_ACTIVE`. | Test + Live |
| **AC9** Failure scenario (F1) | With one component occupied: the composite reservation fails, every other hold is released, the customer and agency journals record **zero** signatures, and no USDC moves. | Test + Live |
| **AC10** Evidence linkage | `get_rental` on the composite returns component rentalIds and txids; the customer's MCP verifies each on-chain; component rental state is labeled as provider-attested. | Test + Live |
| **AC11** Invariants | Property tests for C1–C4, C8 and C10 with randomized interleavings of reserve, activate, component failure, crash/restart and time jumps (mock facilitator). | Test |
| **AC12** Crash recovery (F10) | Kill the agency between E1 and E2; on restart it resumes, E1 is not paid again, and the composite reaches `ACTIVE` or `REFUND_DUE`. | Test (real child process, as in PR #4) |
| **AC13** Post-payment failure (F5) | A component activation fails definitively after E0: the composite becomes `REFUND_DUE`; no further component payments; the active components are handled per M8. | Test; **(S)** Live with refund txid |
| **AC14** Renewal **(S)** | Composite renewal extends to min(new component untils) and never beyond (C4). | Test |
| **AC15** Safety | No secrets in the repo; TestNet only; production-signer constraints of P27 respected for both agent and agency spending. | Review |

## 13. Remaining technical risks
| # | Risk | Severity | Mitigation |
|---|---|---|---|
| R1 | **The agent-side payment path is not finished.** No production signer is approved, and the MCP has no activate, renew, release or operate tools. The composite demo needs both, for two payers (customer and agency) | **Critical (schedule)** | Complete Phase 2 first (roadmap T1–T2). Cut line in §14 |
| R2 | **Schedule.** 12 days to the deadline (2026-12-31 18:29 UTC); plan for a Dec 30 submission | Critical | The cut line keeps the composite to fixed manifest + F1 failure |
| R3 | **Hold timing across tiers**: customer settle (~5–6 s observed, n=2) plus three component settles must finish inside component holds minus safety | High | C3; parallel component activation; measure live before recording |
| R4 | **The agency is a single point of failure and briefly holds customer funds** | Medium (inherent) | Disclose; refund path F5; E0–E3 verifiable |
| R5 | **The agency process holds a spending key and runs unattended** | High | Same GuardedSigner and policy as any agent, plus C5 (spend only against confirmed revenue); per-composite budget |
| R6 | MCP supports **one provider per secrets home** (005.2.1) | Medium | The agency uses one home per provider inside the service; the Agency Agent's discovery runs one MCP per provider, or read-only discovery without secrets |
| R7 | Facilitator rate limits or fee-sponsorship changes with four payments per demo run | Medium | Pre-fund ALGO; verify in a dry run; keep the Phase 0 evidence as fallback |
| R8 | Narrative drift: claiming "atomic package" or "on-chain rental" | Medium | Presenter notes (§11) and product-narrative rules |
| R9 | Composite `until` drift if component providers' clocks differ | Low | C4 skew margin; strict `<` |

## 14. Implementation roadmap
Dependencies are prerequisite → dependent. Estimates are working days for one developer with an agent.

| Task | Content | Depends on | Est. | Cut line |
|---|---|---|---|---|
| **T1** Production signer decision and implementation | Owner approves the signer design (key storage, backend contract `DefinitiveSigningFailure`, `lastValid` bound); real Ed25519 backend behind GuardedSigner; TestNet only | PR #4 review | 1–2 | **Required** |
| **T2** MCP payment tools | `activate_rental`, `release_rental`, `operate_device` (renew optional) wired to the payment core; end-to-end against one provider on TestNet | T1 | 2 | **Required** (also completes the original single-provider demo) |
| **T3** Multi-provider deployment | Catalog from config per instance (venue, AV, stream), separate DB/payTo/ports; `device-sim` per resource | — (parallel with T1) | 0.5 | Required |
| **T4** Composite domain | `rental-domain`: CompositeResource, manifest hashing, composite state machine, C1–C4 and C9 as pure functions; property tests | — (parallel) | 1 | Required |
| **T5** Agency service | Composite provider facade (reusing `rental-server` routes), orchestrator, composition journal, provider clients (one secrets home per provider), C5 policy dimension, gateway | T2, T3, T4 | 2–3 | Required |
| **T6** Failure and recovery tests | F1, F5 and F10 tests; AC11, AC12 | T5 | 1 | F1 required; others best effort |
| **T7** Agency Agent tool | `publish_composite` MCP tool; LLM-driven discovery | T5 | 0.5 | Stretch (script fallback) |
| **T8** TestNet run and evidence | Fund accounts; dry run; record E0–E3 (and E4 if F5 live); evidence script; README table | T5 (+T6) | 1 | Required |
| **T9** Demo recording and submission | Storyboard §11, narrative update, video | T8 | 1 | Required |

Critical path: T1 → T2 → T5 → T8 → T9 ≈ 7.5–9 days, with T3/T4 in parallel. **If T1–T2 slip past 2026-12-24, fall back to the single-provider demo** (the existing storyboard) and present the composite as a tested design with mock-facilitator evidence only. Do not present it as live.

## 15. Final review — answers
1. **The innovation beyond x402 and MCP** is closure under composition with backed obligations. A composite rental is a rental in the same protocol, so an agent can rent resources from independent providers and rent the result out again. The protocol guarantees that the composite is never sold or extended beyond what is actually held underneath (C1–C4). x402 and MCP are the transport.
2. **Why RoR is more than bundling.** A bundle, the original `RentalBundle`, or a Pool grants an entitlement and splits revenue, but **holds nothing** [V]. In RoR the composer is a renter of record: each provider has a real exclusive rental with the composer, under its own lifecycle and consent. The composer carries the failure risk, and the composite can itself be composed again. The customer sees one rental; the providers see one renter each.
3. **Independent provider ownership is preserved** because providers are unchanged: they price, accept, activate, expire and release their own rentals, get paid directly into their own wallets, and never join a split they did not agree to. The agency is an ordinary renter and cannot see or use their secrets beyond its own rentals.
4. **Relation to PoolRegistry.** The manifest adapts Pool membership (`memberKey = H(registry, serviceId)` → `H(providerUrl, resourceId)`), and the "one checkout" is preserved for the customer. The Pool's split settlement is replaced by back-to-back settlement, a principal model instead of a router model. Its consequences are listed in §7.2, and a split checkout is deferred (M6). The Pool's latent closure (a pool is itself an `IServiceRegistry`) is the settlement-side ancestor of the closure property here; RoR adds what the Pool deliberately left out: holding the underlying resources.
5. **The smallest convincing MVP**: three providers with three wallets, one agency with a fixed three-component manifest, one customer with the unchanged client. It shows the F1 refusal with zero payments, then a successful composite rental with four verifiable TestNet payments, one routed operation, and a release that fans out. Renewal, LLM-driven composition, live refunds and depth-2 composition are stretch goals.
6. **Code to reuse rather than rewrite**:
   - `rental-domain` (`computeExpiry`, `isOccupied`, states);
   - `rental-server` as is for the three providers, and its routes and settlement for the agency facade;
   - `device-sim`;
   - the whole PR #4 payment core (intent, policy, GuardedSigner, journal, signingClaim, Algorand transaction validation) as the agency's spending path;
   - `ProtectedJsonFile`, the secrets store and the renterKey flow for the agency's component credentials;
   - the customer's `rental-mcp` unchanged.

   New code is limited to the composite domain, the agency orchestrator and journal, the gateway, one policy dimension (C5), and per-instance config.
7. **The biggest architectural risk** is the unfinished agent-side payment path (R1). It is also the biggest schedule risk: the composite multiplies payers by two and payments by four. Architecturally, the hardest property is the post-payment acquisition window (`ACQUIRING`, §6.3): the agency has been paid and has to acquire three rentals with real money. This is where atomicity is absent, so correctness rests on C3, C5, C6 and C8 and on the existing never-re-sign recovery. If that window is wrong, the agency either double-pays a provider or keeps a customer's money without delivering.
