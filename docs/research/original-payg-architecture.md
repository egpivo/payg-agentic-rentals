# Original PAYG Architecture — Research Notes

Status: research (Task 001). Read-only audit. Nothing in `egpivo/payg-service-contracts` was modified.

Legend: **[V]** verified in source/article · **[P]** proposal · **[U]** unverified assumption · **[Q]** open question

Sources
- Repo: `github.com/egpivo/payg-service-contracts` @ `089cdd2` (152 commits, default branch `main`), cloned read-only.
- Articles (resolved slugs — three of the requested slugs return 404):

| Requested | Resolved | Date |
|---|---|---|
| `/articles/payg-service-contracts` | https://egpivo.dev/articles/payg-service-contracts-article-contracts | 2025-12-16 |
| `/articles/payg-subscriptions` | **No separate article exists** on the index; subscription content is in the article above | — |
| `/articles/payg-rental-services` | https://egpivo.dev/articles/payg-rental-services | 2025-12-21 |
| `/articles/payg-multi-provider-checkout` | https://egpivo.dev/articles/payg-pool-protocol-composition-layer | 2025-12-28 |
| `/articles/payg-private-gallery` | https://egpivo.dev/articles/payg-private-gallery-demo | 2026-01-09 |

So there are **four** distinct articles, not five. The owner should confirm whether a separate subscriptions article was intended (see Q1 in `docs/decisions/architecture-decisions.md`).

---

## 1. Evolution across the series

1. **Article contracts** (Dec 16): one PAYG core with three payment routes: pay-per-read, subscription (access window), and bundle (split across authors).
2. **Rental services** (Dec 21): adds a domain layer, `RentalBase`, on top of the core. The new problem is *exclusivity and coordination*, not payment. In the article's words: "RentalBase answers what and who, not how long or how much."
3. **Pool protocol** (Dec 28): a composition layer. One purchase covers services from *several registries*, with weighted, deterministic settlement and a purchase-level access check (`IPoolAccess.hasPoolAccess`).
4. **Private Gallery** (Jan 9): a demo of the pool. Pool #42 combines art (ArticleRegistry) with hotel space and security (RentalRegistry), split 3:2:1 with a 2% operator fee. It adds no new contract code.

Stable across all four: **one accounting core (`earnings` ledger + pull-based `withdraw`)**, with every domain module inheriting from it or composing over it.

## 2. Article 1 — Article contracts (incl. subscriptions)

- **Problem:** on-chain settlement of article access, so the contract (not the platform) pays writers.
- **Domain:** three routes: pay-per-read (stateless), subscription (`accessExpiry`, `duration = 0` means permanent), bundle (`bundleAccessExpiry`, equal split, remainder to the first article).
- **Interfaces (from the article):** `publishArticle(articleId, price, title, contentHash[, duration])`, `readArticle(articleId)`, `purchaseArticle(articleId)`, `createBundle(bundleId, articleIds, bundlePrice, duration)`, `purchaseBundle(bundleId)`.
- **Security:** OpenZeppelin `Ownable` + `ReentrancyGuard`; custom errors.
- **Tests:** unit, fuzz and invariant tests covering accounting, time boundaries and sequence safety. The author reports that invariants caught more issues than scenario tests.
- **Preserve:** renewal semantics from `AccessLib.computeExpiry`; a single source of truth for price.

## 3. Article 2 — Rental services

- **Problem:** time- and state-dependent exclusive access (one car, one venue).
- **Domain:** `Rental{exclusive, available}`, `currentRenter`, `exclusiveUntil`. Expiry unlocks the resource lazily. Two modes: exclusive (space, vehicles) and non-exclusive (digital).
- **Claims in the article:** "atomic rent + payment + exclusivity" (true on EVM because one `payable` call does both); no on-chain calendar or future bookings (rejected as too gas-intensive); deposits are escrowed and providers cannot withdraw them.
- **Diagrams described:** a state machine with two states (Available ↔ Occupied, unlocked by timestamp) and a rental sequence diagram.
- **Limitations:** no future bookings; no cancellation or refund flow; no threat model beyond the exclusivity invariant.

## 4. Article 3 — Pool / multi-provider checkout

- **Pool** = a purchasable unit that provides access, settlement and membership. Members are providers only; buyers are never members.
- **Interfaces (verbatim from the article):** `getService(uint256) returns (uint256 price, address provider, bool exists)` and `hasPoolAccess(address user, uint256 poolId) returns (bool)`.
- **Settlement:** fee = `price * feeBps / 10_000`; the net is split by weight via `Math.mulDiv`; the remainder goes to the first member; providers are credited on the ledger and withdraw later.
- **Gating:** a rental module checks `IPoolAccess(pool).hasPoolAccess(msg.sender, poolId)`. The pool never calls rental logic, which keeps coupling minimal.

## 5. Article 4 — Private Gallery demo

Worked example: 1 ETH → 0.02 fee, then 0.49 / 0.327 / 0.163, giving 7 days of access in one transaction. Runs in GitHub Pages mock mode or on local Anvil (`make demo`). There is no security or test discussion.

---

## 6. Repository inspection (verified)

### 6.1 Layout [V]
```
contracts/core/PayAsYouGoBase.sol        accounting core (Ownable, ReentrancyGuard, IServiceRegistry)
contracts/core/AccessLib.sol             computeExpiry / isValid
contracts/interfaces/IServiceRegistry.sol
contracts/modules/rentals/{IRentalRegistry,RentalBase,RentalBundle}.sol
contracts/modules/rentals/space/{SpacePayPerUse,SpaceSubscription}.sol
contracts/modules/rentals/equipment/EquipmentPayPerUse.sol
contracts/modules/rentals/digital/{DigitalPayPerUse,DigitalSubscription}.sol
contracts/modules/articles/*             article routes
contracts/composition/pools/{PoolRegistry,SplitLib}.sol
test/*.t.sol                             Foundry unit / fuzz / invariant tests
```
Total Solidity source: 3,381 lines (`wc -l`).

### 6.2 PAYG core — `contracts/core/PayAsYouGoBase.sol` [V]
- State: `mapping(uint256 => Service) services` (`id, price, provider, usageCount, exists`), `mapping(address => uint256) earnings`, `uint256[] serviceIds`.
- `registerService(id, price)`: price > 0, unique id, `provider = msg.sender`.
- `useService(id) payable`: requires `msg.value >= price`, increments `usageCount`, credits `earnings[provider] += price`, and **refunds any excess immediately with `call`** (a push refund; no `nonReentrant` on `useService`).
- `withdraw() nonReentrant`: zeroes the balance, then transfers (checks-effects-interactions).
- **Settlement model = credit on purchase, pull on withdraw.** There is no metering beyond `usageCount`, no refund of the price, and no failure recovery other than revert.

### 6.3 `RentalBase` — `contracts/modules/rentals/RentalBase.sol` [V]
```solidity
struct Rental { uint256 rentalId; string name; string description; bytes32 assetHash;
                uint256 listDate; bool available; bool exclusive; }
mapping(uint256 => Rental)  public rentals;
mapping(uint256 => address) public currentRenter;   // exclusive only
mapping(uint256 => uint256) public exclusiveUntil;
```
- `_rentalAvailable(id)` (modifier `rentalAvailable`): reverts `RentalNotAvailable` if `!available`. For exclusive rentals it **lazily ends** expired exclusivity (`until <= block.timestamp`, then `_endExclusiveRental`), and reverts `RentalCurrentlyExclusive` only when `renter != msg.sender && until > block.timestamp`.
- **Double-rental prevention** is that check plus EVM transaction serialization. Two renters cannot both pass, because the whole call (check + `_startExclusiveRental` + payment) is a single atomic transaction.
- Note [V]: the **current renter may call again while active** (the `renter != msg.sender` exemption). In `SpacePayPerUse.useSpace` / `EquipmentPayPerUse.useEquipment` this **overwrites** `exclusiveUntil = block.timestamp + duration` rather than extending it, so a renewal mid-rental *shortens* the remaining paid time. Only `SpaceSubscription` extends (via `AccessLib.computeExpiry`). Flag this for the port.
- Events: `RentalListed`, `RentalAvailabilityChanged`, `ExclusiveRentalStarted(id, renter, until)`, `ExclusiveRentalEnded(id, renter)`.

### 6.4 Rental variants [V]
| Contract | Entry point | Duration | Exclusivity | Money |
|---|---|---|---|---|
| `SpacePayPerUse` | `useSpace(id) payable` | `defaultUsageDuration[id]` (0 → `now + 1`) | always exclusive | `useService` |
| `EquipmentPayPerUse` | `useEquipment(id) payable` | same as above | `_exclusive` flag at listing | `useService` |
| `DigitalPayPerUse` | `useDigitalService(id, qty) payable` | none | never (`false`) | `pricePerUnit * qty` |
| `DigitalSubscription` | `subscribeToService(id, creditsOrDuration)`, `useDigitalService` | credits or time (`creditsRemaining`, `accessExpiry`) | non-exclusive | ledger |
| `SpaceSubscription` | `rentSpace(id) payable`, `useSpace`, `returnDeposit(id, renter)` | `computeExpiry` (extends) | exclusive | price → earnings; deposit escrow |
| `RentalBundle` | `createBundle`, `purchaseBundle` | `bundleAccessExpiry` | **does not lock member rentals** | equal split + remainder |

**Deposits (`SpaceSubscription`)** [V]: `depositsHeld[user][id]` and `totalDepositsHeld`. On renewal only the delta is charged. If the provider lowers the deposit to 0, the old deposit is refunded on the next rent. Only the **provider** can return a deposit (`returnDeposit`, `onlyProvider`), and there is no renter-initiated claim or dispute path. The overridden `withdraw()` enforces `balance >= totalDepositsHeld + amount`, so escrow is protected from provider withdrawals.

**Gap** [V]: `RentalBundle.purchaseBundle` credits providers inside the *bundle contract's own* `earnings`, and it grants `bundleAccessExpiry` without touching any member's `currentRenter`. **Bundles therefore do not reserve exclusive resources.**

### 6.5 Composition — `contracts/composition/pools/PoolRegistry.sol` (666 lines) [V]
- `Pool{poolId, operator, operatorFeeBps, totalShares, accessDuration, exists, paused}`. Price lives in `services[poolId].price`, the single source of truth.
- Members are keyed by `bytes32 memberKey` over `(serviceId, registry)`, so the same id in different registries is allowed (`test/PoolRegistry.crossRegistry.t.sol`). `MAX_MEMBERS_PER_POOL = 25`.
- `purchasePool(poolId, affiliate) payable nonReentrant`: fee → operator, `SplitLib.calculateSplits`, `registry.getService` per member (reverts if a member no longer exists), remainder → first member, `computeExpiry`, refund of the excess last.
- The `affiliate` parameter is only emitted in an event; it receives no money.

### 6.6 Tests [V]
- Config (`foundry.toml`): `fuzz = { runs = 100 }`, `invariant = { runs = 10 }`. CI (`.github/workflows/ci.yml`) runs `forge build`, `forge test --gas-report`, and coverage excluding fuzz tests.
- Invariants: `PayAsYouGoBase.invariant.t.sol` (`contractBalanceMatchesUnwithdrawnEarnings`, `totalEarningsMatchesSum`, …), `PoolRegistry.invariant.t.sol` (`AccessExpiryMonotonic`, `ContractBalanceMatchesEarnings`, `TotalSharesMatchesMemberShares`), `SpacePayPerUse.invariant.t.sol` (`exclusiveFieldsPaired`), and `ArticleBase.invariant.t.sol`.
- Fuzz: `AccessLib.fuzz`, `SplitLib.fuzz`, `ArticleBase.fuzz`, `PoolRegistry.split.invariant` (`TotalEarningsConservation`).
- Unit: Space/Equipment duration and exclusivity, `SpaceSubscription` deposit and renewal cases, pool cross-registry cases.
- **Not found** [V by grep]: no test file mentions reentrancy; no tests for `RentalBundle`, `DigitalPayPerUse` or `DigitalSubscription`; no payment-failure or state-recovery tests (on EVM, revert is the recovery). `SpacePayPerUse.invariant` has a single invariant and does not assert "at most one active renter" across actors beyond field pairing.

## 7. What to preserve vs. replace

| Concept | Verdict |
|---|---|
| Service registry + `earnings` ledger + pull `withdraw` | **Preserve the concept.** On Algorand, payments go directly to `payTo` through x402. An on-chain ledger is only needed for multi-payee splits (pools). |
| `RentalBase` semantics (`exclusive`, `available`, `currentRenter`, `exclusiveUntil`, lazy expiry) | **Preserve exactly.** This is the domain core. |
| `AccessLib.computeExpiry` / `isValid` | **Preserve directly** (a pure function; trivial to port to TS and Algorand Python). Apply it to exclusive pay-per-use renewal too, which fixes the shortening issue in §6.3. |
| `SplitLib` (mulDiv, remainder to first member) | Preserve the algorithm. |
| Deposits escrowed in contract balance | **Replace.** The x402 `exact` scheme pays `payTo` directly, so escrow needs a contract `payTo` or a separate flow (Phase 3+). |
| `msg.value` overpay refunds | **Drop.** x402 `exact` requires the amount to match exactly (facilitator `ErrAmountMismatch`). |
| `payable` atomic rent+pay | **Replace** with a reservation-first lifecycle (see `docs/architecture/rental-payment-lifecycle.md`). |
| `IPoolAccess` decoupling | Preserve as an interface in the composition layer. |
