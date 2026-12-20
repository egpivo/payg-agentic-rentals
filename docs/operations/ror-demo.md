# Rentals of Rentals demo (depth two, MOCK payments)

> **All payments in this demo are MOCK.** No TestNet transaction, wallet, funding or secret is involved. The composite entry point (`apps/composite-provider/src/main.ts`) refuses non-loopback `FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL`.

Hierarchy, defined by configuration only:

```
media-campaign  (composite, config/composites/media-campaign.example.json)
├─ event → event-production  (composite, config/composites/event-production.example.json)
│          ├─ venue       (primitive, config/providers/venue.example.json)
│          ├─ av          (primitive, config/providers/av.example.json)
│          └─ livestream  (primitive, config/providers/livestream.example.json)
└─ ads   → ads  (primitive, config/providers/ads.example.json)
```

Both composites run the same `apps/composite-provider` code.

## A. One-command demo (recommended)

```sh
npm ci
node --no-warnings=ExperimentalWarning --import tsx --test apps/composite-provider/test/gate-c4.test.ts
```

This starts four primitive providers with device simulators and two composite providers as real loopback HTTP servers, each with its own SQLite DB, against a mock facilitator, mock chain and mock algod. It then runs the Gate C4 scenarios: lifecycle, cycle and depth limits, leaf loss, crash recovery at each level, and refused reservation. Everything runs on a fake clock and finishes in a few seconds.

## B. Multi-process layout

This requires a loopback mock facilitator, algod and indexer at `FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL`. The repository has no standalone mock-network process (the one used by `providers-launcher.test.ts` is test-only), so you must supply one.

```sh
export FACILITATOR_URL=http://127.0.0.1:<mock> ALGOD_URL=http://127.0.0.1:<mock> INDEXER_URL=http://127.0.0.1:<mock>
export VENUE_PROVIDER_INTROSPECT_SECRET=... AV_PROVIDER_INTROSPECT_SECRET=... LIVESTREAM_PROVIDER_INTROSPECT_SECRET=... ADS_PROVIDER_INTROSPECT_SECRET=...
export EVENT_PRODUCTION_INTROSPECT_SECRET=... MEDIA_CAMPAIGN_INTROSPECT_SECRET=...   # local, ≥16 chars
mkdir -p data
# 1. primitives (conflict check runs first; each server and device-sim is its own OS process)
npm run providers:up -- config/providers/venue.example.json config/providers/av.example.json \
  config/providers/livestream.example.json config/providers/ads.example.json
# 2. inner composite (retries discovery until the primitives answer)
COMPOSITE_CONFIG=config/composites/event-production.example.json npm run start:composite
# 3. outer composite (discovers event-production as an ordinary component)
COMPOSITE_CONFIG=config/composites/media-campaign.example.json npm run start:composite
```

Use a separate shell for each step, and start the inner composite before the outer. Check the exact `introspectSecretEnv` names in each config file.

The customer then uses the ordinary protocol against `http://127.0.0.1:8462`:
1. `GET /resources/campaign-01` (`kind: "composite"`, `depth: 2`).
2. `POST /rentals`, then `POST /rentals/:id/activate` (402) and a signed mock payment.
3. `POST /device/campaign-01/operations` with `{"operation":"event/venue/unlock"}`.
4. `POST /rentals/:id/release`.

## What to look for

- `component.held` → `customer.payment_claimed` → `component.paid` → `composite.active` in each composite's orchestration DB (`<dbPath>.orchestration`), at both levels.
- After release, every primitive rental is `ENDED`.
- `composite.refund.liability` on `GET /rentals/:id` is non-zero only when a refund is owed. It is never cleared without verified evidence.

## Changes and propagation between levels (PR #12 remediation)

- **Manifest vs. quote (C4-F1).** A price-only change at `event-production` is a *quote* change: `media-campaign` (fixed price) keeps accepting reservations; with a cost-plus composite (`markup`) a customer that named an earlier `quoteId` gets `409 QUOTE_CHANGED` with the new quote and re-authorizes; an expired quote gives `409 QUOTE_EXPIRED`. Quotes live `composition.quoteTtlSec` (default 60 s).
- **Manifest binding.** If `event-production` is restarted with a *materially* different configuration (other components, `resaleAllowed: false`, another hold window or payee), its manifestHash changes. New outer reservations are then refused with `409 MANIFEST_CHANGED` before any hold is taken. An outer rental that is already `HELD` fails before the inner composite is paid: the customer is refunded and every hold is released. An `ACTIVE` outer rental is denied on its next forward or reconcile (`403 MANIFEST_CHANGED`), with a refund owed and every component released. Restarting with the **same** configuration is harmless. To serve new reservations after an intentional change, restart the outer composite so that it re-discovers its components.
- **Polling latency.** Each composite reconciles every 5 s. A leaf lost under `event-production` is visible at the inner level within one interval and at `media-campaign` within one more, so about 10 s in the worst case. Forwards never wait for that: every operation re-observes first and fails closed.
- **What to look for:** `component.binding_rejected` (changed) or `component.binding_unverified` (could not check) in the orchestration DB; `composite.degraded` / `composite.degraded_manifest_changed`; `composite.components[].innerComposite` on the outer `GET /rentals/:id`.
- An inner refund (`REFUNDED` at `event-production`) never marks the outer customer refund as done. Each level needs its own verified refund evidence.
