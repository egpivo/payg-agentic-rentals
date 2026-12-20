# Composite Provider (Task 007.3, Gate C3)

A Composite Provider is two things at once:

1. **A provider.** It offers composite resources through the *ordinary* rental protocol: the same endpoints, the same `402` / x402 `PAYMENT-SIGNATURE` flow, the same renterKey and access token. A customer needs no composite-specific tool.
2. **A renter.** It gets its backing rentals from other providers over HTTP through that same protocol. A component can be a primitive provider or another Composite Provider (depth two, Task 007.4).

The implementation is generic. Every composite, every component and every `role` label comes from configuration (`config/composites/*.example.json`). There are no example names in `apps/composite-provider/src`.

Settlement is **mock only**. Task 008 (shared financial authority, exposure ledger, refund liquidity) is not implemented here.

## Modules (`apps/composite-provider/src`)

| Module | Responsibility |
|---|---|
| `config.ts` | Zod schema. Fields: `providerId`, `publicUrl` + `payTo` (canonical identity), `port`, `dbPath`, `introspectSecretEnv`, `timing`, `composition{activationBudgetSec, skewSec, obsWindowSec}`, `settlement{mode:"mock"}`, and `resources[]` with `components[{role, providerUrl, accessUrl, resourceId, durationSec}]` |
| `catalog.ts` | Discovery through `GET /resources/:id`. A composite component's manifest is fetched from `GET /resources/:id/manifest` and checked against its `manifestId`. The module builds the `CompositionManifest`, runs `validateManifest` (resale permission, canonical ids, cycles, depth/leaf limits, duration + skew coverage, hold feasibility, verified nested manifests) and publishes the result via `toCompositeResource`. The customer hold is nested inside every component hold. Operations are exposed as `<role>/<operation>` |
| `client.ts` | `ProtocolClient`, the ordinary-protocol HTTP client: reserve, activate, view, release, cancel, operate. A transport failure is `status 0`, meaning the outcome is unknown. It is never treated as a refusal |
| `protocol.ts` | `CompositeProtocol implements RentalProtocol`. It wraps a stock `RentalService` (the same reserve / 402 / settle / token / release code that every primitive provider runs) and coordinates it with the orchestrator. It also serves the manifest |
| `orchestrator.ts` | Drives the pure composition domain (`transition`, `openComposite`, `isBacked`, `routeDecision`, obligations) with real HTTP calls. Each step is persisted. Steps for one composite rental run one at a time |
| `settlement.ts` | `ComponentPayer` interface plus `MockComponentPayer`, which signs exactly the quoted amount to the quoted `payTo` and refuses anything else. `RefundSettlement` interface plus `ManualRefundSettlement` (the default: nothing is submitted, so the refund stays owed) |
| `store.ts` | The composite's own SQLite file (`<dbPath>.orchestration`), separate from the customer-rental DB |
| `instance.ts` | Wiring: discovery (falling back to the last verified catalogue snapshot if a component provider is down at restart), then `createProviderInstance` with the hook, the orchestrator, `createApp`, the manifest route, the access gateway and the reconciler |
| `main.ts` | `COMPOSITE_CONFIG=<file> npm run start:composite`. It **refuses to start unless** `FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL` are loopback URLs, because settlement is mock only |

Changes to existing code (small and generic):
- `RentalProtocol` interface in `rental-server/app.ts`. Handlers may be async.
- New endpoint `POST /rentals/:id/cancel`. It moves an unpaid HELD reservation to `EXPIRED` (`endReason: "cancelled"`) and is idempotent. A HELD rental has no claimed payment, because the claim moves it to SETTLING atomically.
- New internal helpers on `RentalService`: `ServiceHooks.onActivationClaim`, `peek`, `clampHold`, `cancelHeld`, `releaseInternal`.
- Provider config gains `resaleAllowed` (default `false`). `Resource.resaleAllowed` is optional.

## Persistence

| Table | Content |
|---|---|
| `composite_rentals` | The customer `rentalId`, a durable mapping to the bound `manifestId`, the customer `payer`, `phase` (`opening`/`open`), the domain `CompositeRental` JSON (state, observations, per-component payment status, obligations, customer and refund txids), and the customer access token withheld until backing is verified |
| `component_links` | The customer rental ↔ component rental mapping: role, providerId/URL, accessUrl, quoted amount and payTo, a stable `idempotencyKey`, the component `renterKey`, `component_rental_id`, the signed `payment_header` and `payment_tx_id` (UNIQUE), and the component access token |
| `composite_events` | Append-only orchestration trace |
| `catalog_snapshot` | The last verified catalogue (manifests) |
| `refund_intents` | Write-ahead customer refund intent per rental (`tx_id`, opaque signed `payload`, `state` = `prepared`/`sent`/`submit_started`) |
| `accounting_entries` | C3-F2 / M8 accounting, one row per (rental, kind, component), never updated: `customer_refund_owed` (amount, customer txId), `customer_refund_settled` (only with the confirmed refund txId), `agency_loss` (componentKey, role, amount, component payment txId, `basis` = `paid` / `unknown_outcome`) |
| `mock_payer` | The **mock** payer key. It is never funded and only used against a mock facilitator |

`composite_rentals.acquire_deadline` holds the persisted ACQUIRING deadline (added by an in-place `ALTER TABLE` on older DBs).

**Write-ahead rule.** An intent is persisted before its side effect:
- the component `idempotencyKey` and `renterKey` before `reserve`;
- the signed component payment before it is sent;
- the customer txid (in the claim hook, inside the customer-claim transaction) before the customer payment is settled;
- the customer refund intent (txId + signed payload) before it is sent (C3-P2-1, below).

After a crash, the same request is replayed and the provider deduplicates it. Nothing is ever re-signed.

## State flow

```
reserve ─► customer HELD (inner RentalService)
        ─► reserve EVERY component (idempotent) ──any refused──► cancel customer hold, release acquired holds (REFUSED)
        ─► openComposite: HELD, customer hold clamped to min(component holds) − (settleSafety + activationBudget)   [N3]
activate (no header) ─► 402 for the composite price to the composite payTo
activate (header)    ─► preflight: re-observe every component hold ──lost──► HOLD_LAPSED → EXPIRED, release holds (customer never settled)
                     ─► claim hook: HELD → SETTLING (customer txid persisted) ─► settle (stock pipeline)
                     ─► CUSTOMER_PAYMENT_CONFIRMED ─► ACQUIRING
                     ─► for each component: 402 → mock payer signs → persist → send; 200 = confirmed (+ token)
                         definitive rejection (typed 4xx before signing) ─► COMPONENT_FAILED → REFUND_DUE (+refund, +release), token revoked
                         unknown (any non-success after signing, lost reply) ─► stays ACQUIRING, component UNRESOLVED, re-observed later
                         lost reply, component observed ACTIVE (our payment) ─► rotate component token (C3-F1) ─► confirmed
                         acquisition deadline ─► REFUND_DUE (+refund, +release per component), never ACTIVE
                     ─► observe every component ACTIVE ─► BACKING_OBSERVED → ACTIVE (exclusiveUntil = now + duration ≤ nested window) [B1, N4, item d]
                     ─► token returned
operate  ─► introspect token (composite ACTIVE) ─► re-observe EVERY component ─► unknown/stale: 503, nothing forwarded   [O1]
                                                 ─► definitively gone: DEGRADED → REFUND_DUE, access revoked
                                                 ─► routeDecision allow ─► forward "<op>" to the component's access URL with the component token
release  ─► customer ENDED ─► RELEASED → ENDED ─► release obligation per component (release → cancel → observe) until evidence     [K2]
reconcile (startup + interval) ─► stock customer-payment reconciler, then every unfinished composite: finish opening, resolve
          SETTLING/UNKNOWN from the customer payment outcome, resume ACQUIRING (resend persisted payments), apply expiry,
          retry open obligations, submit/verify refunds
```

Obligations are closed only with evidence:
- `released:<endedAt>`, `cancelled:<endedAt>`, `observed:<state>@<t>`, or `no_component_rental` for a component that was never reserved;
- for a refund, the submitted refund txid, and only after `RefundSettlement.verify` returns `confirmed` for that same txid.

An unreachable provider leaves its obligation `pending`, and the reconciler retries it.

## Component outcome classification (C3-P2-4)

`classifyOutcome` (`client.ts`) puts every component reply in one of three classes:

| Class | When |
|---|---|
| `success` | The expected success status (e.g. `200` + token for a paid activate; `200/201` for reserve) |
| `definitive_rejection` | A typed rejection (`4xx` with a string `error` code) received while **no payment had been signed** for that request. Also a local payer refusal to sign (quote mismatch). |
| `unknown` | Everything else: lost response / transport failure (`0`), any `5xx`, an untyped `4xx`, and **any** non-success (`202`, `400`, `401`, `403`, `404`, `409`, `5xx`, lost) once the component payment was signed or sent |

Unknown is never failure:
- the component holding keeps `paymentStatus: "unknown"` (UNRESOLVED) and every obligation is kept;
- no replacement payment and no new signature, ever: reconciliation re-observes the component rental (`GET /rentals/:id`) and, only if it is still `HELD` (or `ACTIVE` without our token), resends the **same persisted** `PAYMENT-SIGNATURE` (same txId);
- observed `ACTIVE` with our token → `confirmed`; observed `ENDED`/`EXPIRED` → backing lost (release + refund path; the payment outcome stays recorded as unknown); `SETTLING`/`UNKNOWN`/unobservable → still unknown;
- no NEW component payment is signed while another component of the same rental is unresolved;
- access stays denied (customer `202`, no token) while anything is unresolved, and the composite never becomes ACTIVE while any component lacks a confirmed payment **and** its access token.

A reserve whose outcome is unknown refuses the composite (fail closed) but keeps that component's release obligation; the obligation replays the same idempotent reserve to discover the component rental and then releases it. Only a typed rejection closes it as `no_component_rental`.

## Acquisition deadline (C3-P2-2)

- `composition.acquisitionDeadlineSec` (default `120`, max `86400`) bounds ACQUIRING. The absolute deadline (`now + acquisitionDeadlineSec`) is written to `composite_rentals.acquire_deadline` once, when the rental first enters ACQUIRING, and is reused after a restart (never reset). Time comes from the injected clock.
- At or after the deadline, `ACQUISITION_DEADLINE` fires (domain transition, `ACQUIRING` only) → `REFUND_DUE`, with the customer refund obligation and a release obligation for every component. Whether some component outcome was still unresolved is journal detail (`composite.acquisition_deadline.unresolved`) and stays visible per component (`paymentStatus` `unknown`, release obligation open). Customer access is revoked. `BACKING_OBSERVED` is invalid after the deadline, so the rental can never be activated, even if a provider recovers.
- No refund is marked complete without `verify` = `confirmed` for the same txId; no obligation is erased; no payment is authorized after the deadline.

## Independent obligations: customer refund vs. component releases (C3-F2, 2026-12-20)

Owner decision (C3-F2, modified semantics): after a definitive "cannot deliver" decision (acquisition deadline, definitive component rejection, lost backing while ACTIVE, payment confirmed with holds lost), the customer refund and the component releases are **separate durable obligations**:

- **Customer refund.** `refund_customer` obligation recorded in the domain record; the write-ahead intent (`refund_intents`) is persisted before submission; an unknown send outcome resends the SAME payload/txId. It proceeds **without waiting** for any component release (the C3-P2-2 gate that held the refund in `RECOVERY_REQUIRED` until every release had evidence is removed). The customer-visible refund status is driven only by refund evidence: `domain.customerRefundStatus` → `owed` / `submitted` / `refunded`; `refunded` requires `REFUNDED` with the `refund_customer` obligation closed by the confirmed refund txId.
- **Component releases.** One `release_component` obligation per component, each with its own state (`open`/`pending`/`done`) and evidence (`released:` / `cancelled:` / `observed:ENDED|EXPIRED@` / `no_component_rental`). They keep running on every reconcile, also after the composite is `REFUNDED` (a terminal state with an open obligation stays on `store.unfinished()`). `domain.componentReleaseStatus` reports them; never `done` without provider evidence.
- **Accounting (M8).** The agency absorbs unrecovered component costs. A release ends a component rental but returns no money, so every component payment we signed is recorded as `agency_loss` (`componentKey`, `role`, `amount`, payment `txId`; `basis` `paid` if confirmed, `unknown_outcome` if signed with an unknown outcome — an upper bound). With `customer_refund_owed` and `customer_refund_settled` (refund txId) both obligations reconcile independently. Entries are idempotent and also journaled as `accounting.*` events.
- **View (additive).** `GET /rentals/:id` → `composite.refund.status` and `composite.releases[] {role, state, evidence}`.
- **Legacy.** `RECOVERY_REQUIRED` is no longer entered. A record persisted in it by the previous version is moved to `REFUND_DUE` by `RECOVERY_RESOLVED` on the next reconcile (no release gate); its open release obligations are kept.

## Write-ahead refunds (C3-P2-1)

`RefundSettlement` gains optional `prepare(req) → {txId, payload}` and `send(intent) → "sent" | "unknown"`:
1. `prepare` builds and signs the refund without sending it;
2. the intent is persisted in `refund_intents` (`prepared`) **before** `send`;
3. `send` is called; `"sent"` → `REFUND_SUBMITTED` (→ `REFUND_PENDING`); `"unknown"` → stays `REFUND_DUE` and the same intent is resent next time.

After a crash between 2 and 3 the reconciler resends the same intent (same txId) and never prepares a new one. A new intent is only prepared if the stored txId is listed in `supersededRefundTxIds` (owner-approved `REFUND_ABSENT` with cannot-settle evidence).

A legacy settlement with only `submit` gets a durable `submit_started` marker before the call. If the process dies inside `submit`, the outcome is unknown: `submit` is never called again automatically for that rental (`refund.submit_outcome_unknown` event; operator reconciliation).

## Secrets at rest (C3-P2-3)

- Component `renterKey`s, component access tokens, the withheld customer token (`pending_token`) and the mock payer key must stay recoverable (they are sent later), so they are **encrypted**, not hashed: AES-256-GCM (`secrets.ts`, format `enc:v1:<iv>.<tag>.<ct>`), with additional data binding each value to its column and row, so a value copied to another row does not open.
- The 32-byte key comes from a **key file** (base64 or hex), never from an env var: `secretsKeyFile` in the composite config, default `<dbPath>.orchestration.key`, created `0600` on first start. Operators should put it on a different volume/backup set than the DB.
- The orchestration DB is created `0600`; `-wal`/`-shm` are set to `0600`. An existing DB, `-wal`, `-shm` or key file with any group/other permission bit makes startup fail (`InsecureFileError`). The operator must `chmod 600`; the provider does not widen or silently fix modes.
- A DB written before this change has plaintext secrets: they are sealed in place on the first open.
- Not encrypted: the signed component `payment_header` and the refund `payload` (signed payments to fixed recipients; replay only re-submits the same payment, which is idempotent), ids, amounts and the event trace (which never contains secrets).
- A wrong key or a tampered value fails closed (`SecretKeyError`).

## Token recovery (I-1) and lost component activation replies (C3-F1, 2026-12-20)

- `rotateAccessToken(rentalId, renterKey)` is a **required** member of the shared `RentalProtocol` (`apps/rental-server/src/app.ts`), route `POST /rentals/:rentalId/access-token/rotate` (from PR #9, A3-P1-1). No optional method, no 501 fallback.
- **Composite (customer-facing token).** `CompositeProtocol.rotateAccessToken`: renterKey auth via the inner RentalService (401 missing, 404 wrong key / unknown rental, no existence leak); then, serialized with the rental's orchestration steps, the **composite** must be `ACTIVE` (verified backing) and the customer payment confirmed with the recorded txId, otherwise 409 `NOT_ACTIVE` (HELD/REFUSED) / `PAYMENT_IN_PROGRESS` (SETTLING/UNKNOWN/ACQUIRING — the inner rental is already ACTIVE then, so this check is what keeps a token from leaking before backing is verified) / `REFUND_OWED` / `RENTAL_ENDED` / `PAYMENT_NOT_CONFIRMED`. The rotation itself is the inner RentalService's single IMMEDIATE transaction (hash swap: the old token is invalid at once; concurrent calls leave exactly one valid token). A withheld pending token is dropped. Never pays, signs or logs the token.
- **Components.** `ProtocolClient.rotateAccessToken(base, rentalId, renterKey)` — the same call for a primitive or a nested composite.
- **C3-F1.** When a component with our persisted payment (`payment_tx_id`) is observed `ACTIVE` but we hold no token (the paid activation reply was lost), the orchestrator calls the component's rotate, stores the token sealed (SecretBox) and marks the payment `confirmed` (`component.token_recovered`, evidence `observed:ACTIVE+token_rotated`), then continues to `BACKING_OBSERVED` → `ACTIVE` without waiting for the deadline. A failed rotation (`component.token_recovery_failed`) is retried on the next reconcile. It never signs or sends a payment. If the deadline passes first, the normal deadline path applies.

## Access gateway

`POST /device/:resourceId/operations` with `Authorization: Bearer <token>` and body `{operation: "<role>/<op>"}`. This is the same shape as a device endpoint, so a parent composite forwards to a child composite exactly as it forwards to a primitive device. For example, `event/venue/unlock` goes from the outer composite to the inner composite, which forwards `venue/unlock` to the primitive device.

## Depth two

Nothing assumes that a component is primitive:
- discovery verifies nested manifests;
- the outer composite reserves, pays, observes, forwards to and releases the inner composite through the same protocol;
- the inner composite completes its own acquisition inside the outer's activation request.

`apps/composite-provider/test/depth-two.test.ts` shows this:
- a composite rents a composite (`media-campaign` over `event-production` + `ads`);
- windows are nested across both levels;
- operations are forwarded across both levels;
- release reaches every primitive;
- a third level is rejected with `DEPTH_EXCEEDED`.

### Gate C4 evidence (Task 007.4)

The hierarchy exists only in configuration (`config/composites/media-campaign.example.json` names the `event-production` composite as an ordinary component). Both levels run the same `apps/composite-provider` code. `apps/composite-provider/test/gate-c4.test.ts` covers:

| # | Property | Test |
|---|---|---|
| 1 | Discovery + reservation via the ordinary protocol (`GET /resources`, `POST /rentals`, 402 → signed payment) | `1–5` |
| 2 | Recursive acquisition: the inner composite and every leaf hold exactly one rental | `1–5` |
| 3 | Hold windows nest (outer < inner < leaf); access windows nest with `skewSec` at each level | `1–5` |
| 4 | `event/<leaf>/<op>` and `ads/<op>` reach each primitive device with its own rental | `1–5` |
| 5 | Release reaches every primitive through the inner composite | `1–5` |
| 6 | Cycle (A ⊃ B ⊃ A) refused at manifest validation (`CYCLE`); a third level refused (`DEPTH_EXCEEDED`); no holds taken | `6a`, `6b` |
| 7 | Leaf lost while ACTIVE → inner `REFUND_DUE`; outer fails closed, `REFUND_DUE`, refund owed at both levels; surviving backing released | `7` |
| 8 | Crash + restart (same DB) of the outer and of the inner orchestration; no duplicate payment at any level | `8a`, `8b` |
| 9 | Leaf hold refused at reservation → refused at both levels, no payment anywhere, all acquired holds cancelled | `9` |

Every scenario also checks that no obligation is closed without evidence and that every open obligation or owed refund stays in `store.unfinished()`.

How failures propagate: the inner composite ends its customer rental (the outer's component rental) when it degrades. The outer observes that rental as gone on its next forward or reconcile, and degrades on its own. No cross-level signalling exists beyond the ordinary `GET /rentals/:id`. The runbook is `docs/operations/ror-demo.md`.

### Manifest binding (C4-P2-1, PR #12 remediation)

A nested manifest is verified at discovery, but the inner provider can restart with another configuration. The outer composite therefore binds every reservation to what it validated:

- At reservation, each component link stores `bound_ref_hash` (sha256 of the canonical component quote, `ComponentRef`) and, for a composite component, `bound_manifest_id`.
- **Immediately before any component is reserved**, every component is re-discovered (`GET /resources/:id`, plus `GET /resources/:id/manifest` for a composite). The quote must hash to the bound value, the served manifest must hash to the bound `manifestId` and must still validate (depth 2 / 8 components / 16 leaves, `resaleAllowed`). On any change nothing is reserved and the customer gets `409 MANIFEST_CHANGED` (or `QUOTE_CHANGED`), with no payment possible. If a component cannot be checked, the reservation is refused as `COMPONENT_UNAVAILABLE`.
- **Before anything is signed for a composite component**, the binding is checked again. A change is a definitive failure (nothing signed). The customer payment is then refunded and every acquired component is released. If the component is unreachable, nothing is signed and acquisition retries until the acquisition deadline.
- **Before access is granted** (the `ACQUIRING → ACTIVE` transition, every forward and every reconcile of an `ACTIVE` rental), the binding of every composite component is checked again. A change moves the rental to `DEGRADED → REFUND_DUE` (`403 MANIFEST_CHANGED` on the forward) with release obligations. If the binding cannot be checked, access is denied (`503 BACKING_UNVERIFIED`) and the state is unchanged.
- A restart of the inner composite with the **same** manifest changes nothing.
- Cycle checks (`SELF_REFERENCE`, `CYCLE`) compare `providerIdentityKey` values: the canonical providerId with loopback aliases (`localhost`, `127.0.0.0/8`, `::1`) folded and a trailing hostname dot ignored. Before, they compared raw strings.

### Manifest / quote / commitment versioning (C4-F1, owner Decision 3, 2026-12-20)

C4-P2-1 bound everything to one hash, so a harmless price change refused or refunded a rental. The binding now has three separately versioned parts (`apps/composite-provider/src/catalog.ts`, `quotes.ts`):

| Part | Identity | Covers | Excludes |
|---|---|---|---|
| **Composition manifest** | `manifestId` (full content, as before) + **`manifestHash`** (material fields only) | per component: providerId, resourceId, role, bought duration, holdSec, payTo, `resaleAllowed`, declared depth / compositionPath / leaves and, for a composite component, the nested **material** manifestHash (recursive); the composite's own providerId, resourceId, durationSec, settlement | prices, currency, quote ids and expiries, the composite price |
| **Component quote** | `quoteId` (published by the component, or derived from the price terms) + `quoteHash` | amount, currency (network + asaId), durationSec, quoteId, `expiresAt` = min(published `quoteExpiresAt`, fetch time + `composition.quoteTtlSec`, default 60 s) | identity / structure |
| **Reservation commitment** | `commitmentHash` | manifestId + manifestHash + customer quoteId + every component quote (with hash) + agreed price + customer authorization (`quote` with the named quoteId, or `published_price`) | — |

A composite publishes `manifestHash`, `quoteId` and `quoteExpiresAt` on `GET /resources/:id`, so the next level up versions it exactly like a primitive. The customer price is either fixed (`price`) or cost-plus (`markup`: sum of current component quotes + markup).

**Before customer payment**

- Every NEW reservation first refreshes the component quotes (`QuoteBook.refresh`: full re-discovery through the ordinary protocol). A replay of an earlier request (same agentRef + idempotencyKey) returns that reservation unchanged.
- **Material manifest change** (component swap / another payee, `resaleAllowed` withdrawn, changed structure or hold window, nested structure change) → `409 MANIFEST_CHANGED`, nothing reserved. The changed manifest is not adopted at runtime: every earlier quote for the old manifest is invalid, and the operator restarts the composite (full discovery and validation) to offer the new composition.
- **Quote change with the same total price** (new quoteId or expiry; a component price change absorbed by a fixed composite price) → harmless: a new customer quote is issued, the reservation is accepted (also with the earlier, still valid quoteId) and bound to the refreshed component quotes.
- **Total price change** → a customer naming its earlier `quoteId` gets `409 QUOTE_CHANGED` with `quote` (the new quote) and `previousPrice`; nothing is reserved. Reserving again with the new quoteId re-authorizes. A customer that names no quoteId reserves at the current published price, which the 402 challenge states before anything is paid.
- **Expired quotes are never reused**: a named expired quote → `409 QUOTE_EXPIRED` with a fresh quote; an unknown quoteId → `409 QUOTE_CHANGED`; a component whose published quote has expired (e.g. an inner composite that cannot refresh) → `409 QUOTE_EXPIRED`. Costs above a fixed price → `409 QUOTE_CHANGED` (`quote: null`).
- Immediately before each component is reserved the component is re-validated (`phase "pre"`): same material hash, same price and currency, quote not expired. A harmless update is re-bound (`component.quote_refreshed`). The component's reserve reply must not be priced above the commitment and (composite component) must carry the bound material `manifestHash`; otherwise the hold is unusable and the reservation is refused with release obligations. A nested `manifestId` change with the same material hash is re-bound (`component.manifest_version_rebound`).

**After customer payment** (the commitment is fixed)

- Component acquisition uses the committed `manifestHash`: a composite component is re-validated on material identity only (`phase "post"`; its price is fixed by the component rental already held). A material change → never paid; `REFUND_DUE` with the customer refund and release obligations (C3-F2).
- The committed component price is a **ceiling**. A 402 asking more is never signed (`component.payment_refused`, `PRICE_ABOVE_COMMITMENT`) and goes to the existing compensation / refund path. A 402 asking **less** is paid as asked (`component.price_below_commitment`); the customer price stays the committed price and the difference stays with the agency.
- The customer pays exactly the committed price: preflight and the payment claim refuse a customer rental or record whose price differs from the commitment.

**Journal**: `reservation_commitments` (one row per rental, never updated) and the `reservation.committed` event carry manifestId, manifestHash, compositeQuoteId, every component quote and quoteHash, the price, the authorization and the commitmentHash. `issued_quotes` keeps every customer quote. `customer.payment_claimed` carries commitmentHash and manifestHash. Component links keep `bound_material_hash`, `bound_nested_manifest_hash` and `bound_quote`. `GET /rentals/:id` shows `composite.manifestHash` and `composite.commitment`. Rows written before C4-F1 keep the exact C4-P2-1 comparison. Evidence: `apps/composite-provider/test/remediation-c4f1.test.ts`.

### Recursive token recovery at Level 3 (I-1 / C3-F1, PR #12)

`apps/composite-provider/test/recovery-l3.test.ts`: customer → composite A → composite B → primitives. In one rental, B loses a primitive's activation reply and A loses B's. B recovers its leaf token by rotation (B becomes `ACTIVE`). A then recovers B's composite token through B's `rotateAccessToken` (A becomes `ACTIVE`). The customer rotates A's token, and the old token is invalid at once. A wrong or missing renterKey is rejected at every level (404 / 401). Each payment has exactly one signature and one settlement, and no token appears in logs, composite events or provider traces.

### State propagation (C4-P2-2): polling, latency and limits

There is no push or event channel between levels. The outer composite learns the inner state only by polling the ordinary `GET /rentals/:id` of its component rental:

- **Every forward** re-observes every component and re-checks every composite binding before anything is forwarded. A stale `ACTIVE` can therefore never grant access.
- **Every reconcile** (the stock `main.ts` runs one every 5 s) re-observes the backing of every `ACTIVE` composite. A loss below is reflected **within one reconcile interval per level**, even without customer traffic. Worst case at depth two: about 2 × 5 s, plus the time the primitive provider takes to end the leaf rental.
- A composite component's view must carry `composite.manifestId` equal to the bound manifestId and a `composite.state` consistent with the rental state. A missing or mismatched section, or an `ACTIVE` rental whose composite is not `ACTIVE`, counts as `UNOBSERVABLE`: access is denied and nothing is degraded, because unknown is not loss.
- An inner composite in `DEGRADED`, `REFUND_DUE`, `REFUND_PENDING`, `REFUNDED`, `RECOVERY_REQUIRED`, `REFUSED`, `ENDED` or `EXPIRED` counts as **lost backing** at the outer level: `DEGRADED → REFUND_DUE`, the customer token is revoked, and refund and release obligations are recorded. The outer view shows the inner state as `composite.components[].innerComposite`.
- An unreachable inner composite fails closed (`503`). The outer stays `ACTIVE` and recovers when the inner composite answers again. It is not refunded on an unknown state.
- Refunds are per level. An inner refund to the outer composite never completes the outer customer refund. The outer refund completes only with its own verified refund evidence (`REFUND_CONFIRMED`). Release obligations close only with provider evidence (released, cancelled, or observed `ENDED`/`EXPIRED`).
- **Limitations:** between two polls the outer view may show `ACTIVE` while the inner composite has already degraded. Access is still refused during that window because the forward re-observes first. A forward pays for its safety with one `GET /rentals/:id` per component and two discovery `GET`s per composite component. Fewer `GET`s would need caching or push, which are out of scope.

Evidence: `apps/composite-provider/test/remediation-c4.test.ts`.

## Limitations (MVP)

- **Mock settlement only.** Secrets in the orchestration DB are encrypted (see §Secrets at rest), but the key file sits next to the DB by default. Task 008 replaces the payer and refunds with the shared financial authority.
- **Refunds.** The default refund strategy is manual: a refund stays owed and visible (`composite.refund.liability`) until a strategy prepares, sends and verifies it. No real refund settlement exists yet.
- **Lost component token.** Resolved by C3-F1 (token rotation, above). Level-3 recursive recovery is tested in `recovery-l3.test.ts` (PR #12).
- **Manifest / quote versioning (C4-F1).** A material manifest change is detected and refused, but never adopted at runtime: offering a new composition needs a restart (full discovery and validation). A reservation made while a component cannot be refreshed proceeds on the last validated terms only if every component re-validates right before it is reserved (fail closed otherwise). A lower component price after payment is kept by the agency; the customer price never changes after payment. The ceiling check reads the component's 402 challenge; a provider settling more than it asked is a facilitator-level matter (Task 008).
- **Agency loss is an upper bound** for `unknown_outcome` component payments: a signed payment that never settled is still recorded; Task 008 (financial authority) reconciles it against chain evidence.
- **Unknown component payment after a component rental ended.** If a component rental is observed `ENDED`/`EXPIRED` while our payment to it is unknown, the composite releases and refunds the customer; recovering a possibly-settled component payment from that provider is out of scope (Task 008).
- **No renewals.** Composite renewals return `409 RENEWAL_NOT_SUPPORTED`.
- **Polling.** Backing is re-observed on every forward and on every reconcile (also for `ACTIVE` rentals). There is no push. See §State propagation for the latency bound and its limits.
