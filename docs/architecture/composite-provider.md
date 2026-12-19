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
| `mock_payer` | The **mock** payer key. It is never funded and only used against a mock facilitator |

**Write-ahead rule.** An intent is persisted before its side effect:
- the component `idempotencyKey` and `renterKey` before `reserve`;
- the signed component payment before it is sent;
- the customer txid (in the claim hook, inside the customer-claim transaction) before the customer payment is settled.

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
                         any failure ─► COMPONENT_FAILED → REFUND_DUE (+refund, +release obligations), customer token revoked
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

## Limitations (MVP)

- **Mock settlement only.** The `mock_payer` key and component renterKeys/tokens are stored in the orchestration DB, so protect that file. Task 008 replaces the payer and refunds with the shared financial authority.
- **Refunds.** The default refund strategy is manual: a refund stays owed and visible (`composite.refund.liability`) until a strategy submits and verifies it. `RefundSettlement.submit` is not write-ahead (mock only). Task 008 must persist the refund intent before submitting it.
- **Lost component token.** If a crash happens after a component provider settled but before its response, which carries the one-time component token, was stored, the replay confirms the payment without a token. Forwarding to that component then fails closed (`503`). Recovering requires a token re-issue protocol (follow-up).
- **No renewals.** Composite renewals return `409 RENEWAL_NOT_SUPPORTED`.
- **No acquisition timeout.** A component payment stuck in UNKNOWN keeps the composite `ACQUIRING`, and the customer gets `202`. The time budget belongs to Task 008.3 failure scenarios.
- **Polling.** Backing is re-observed on every forward and on reconciliation. There is no push.
