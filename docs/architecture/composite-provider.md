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

Task 007.4 owns the full Gate C4 evidence set, including failure propagation and recovery at depth two.

## Limitations (MVP)

- **Mock settlement only.** Secrets in the orchestration DB are encrypted (see §Secrets at rest), but the key file sits next to the DB by default. Task 008 replaces the payer and refunds with the shared financial authority.
- **Refunds.** The default refund strategy is manual: a refund stays owed and visible (`composite.refund.liability`) until a strategy prepares, sends and verifies it. No real refund settlement exists yet.
- **Lost component token.** Resolved by C3-F1 (token rotation, above). Level-3 recursive recovery tests are to be added on PR #12.
- **Agency loss is an upper bound** for `unknown_outcome` component payments: a signed payment that never settled is still recorded; Task 008 (financial authority) reconciles it against chain evidence.
- **Unknown component payment after a component rental ended.** If a component rental is observed `ENDED`/`EXPIRED` while our payment to it is unknown, the composite releases and refunds the customer; recovering a possibly-settled component payment from that provider is out of scope (Task 008).
- **No renewals.** Composite renewals return `409 RENEWAL_NOT_SUPPORTED`.
- **Polling.** Backing is re-observed on every forward and on reconciliation. There is no push.
