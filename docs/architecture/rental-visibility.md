# Rental Visibility (Task 011 Phase 1A)

Status: implemented in MOCK mode. Gate E1 is not authorized.

This page covers three things:
- the renter-facing **read model** (`packages/rental-domain/src/read-model.ts`);
- the composite endpoint `GET /rentals/:id/composition` (`apps/composite-provider/src/composition.ts`);
- the four read-only MCP tools (`apps/rental-mcp/src/read-tools.ts`): `list_rentals`, `get_composition`, `get_payment_evidence` and `get_policy`.

The dashboard (Phase 1B) and MCP Apps views (Phase 2) must reuse this read model. They must not re-derive any status from raw records.

## 1. Four facts per node, never conflated

| Fact | Field | Meaning |
|---|---|---|
| Declared | `declared` | The component is in the manifest. A manifest entry alone is never an acquisition. |
| Acquired | `acquisition` | `ACQUIRED`: the composite holds a rental for it. `NOT_ACQUIRED`: it is declared but no rental is held. `UNKNOWN`: acquisition cannot be determined. |
| Observed now | `rentalStatus`, `observedAt` | The provider state read **now**. It is `"UNKNOWN"` whenever the node is not LIVE, and `null` when nothing was acquired. |
| Confidence | `freshness`, `reason`, `lastObservedStatus` | `LIVE`: read now. `STALE`: the provider did not answer, so `lastObservedStatus` holds the stored observation. `UNKNOWN`: nothing is observable. `reason` gives `DOWNSTREAM_TIMEOUT`, `DOWNSTREAM_UNAVAILABLE`, `INVALID_RESPONSE`, `DOWNSTREAM_HTTP_<n>`, `DEPTH_LIMIT` or `BUDGET_EXHAUSTED`. |

A failed lookup never upgrades a state. A component that was last seen ACTIVE but cannot be read now is reported as `rentalStatus: "UNKNOWN"`, `lastObservedStatus: "ACTIVE"`, `freshness: "STALE"`.

`completeness` is `PARTIAL` when the node or any descendant is not LIVE.

## 2. Composition endpoint

- **Authorization:** the stock renterKey check (`RentalService.view`).
  - No key returns 401.
  - A wrong key and an unknown rental both return 404, with the same body as `GET /rentals/:id`, so the response reveals nothing about whether the rental exists.
  - `X-Agent-Ref` and the rentalId alone never authorize.
- **Downstream reads:**
  - The composite reads each component with **its own** stored component renterKey, at the provider URL bound in its own catalogue.
  - Nothing in the request selects a URL.
  - Downstream credentials never travel upstream.
- **Limits:**
  - `X-PAYG-Composition-Depth` is capped at 4; a deeper request gets 422 `COMPOSITION_TOO_DEEP`. Malformed headers get 400. The manifest limits (MAX_DEPTH 2, MAX_COMPONENTS 8, MAX_LEAVES 16) still apply, because the tree comes from the validated catalogue.
  - A primitive read is bounded at 2 s.
  - The whole query is bounded at 6 s.
  - A composite child receives the remaining budget minus 750 ms and is told that smaller budget. A slow leaf therefore times out *at the leaf*, not as a timeout of its parent's whole subtree.
  - Children are read in parallel.
- **Validation:**
  - A downstream composition must pass `CompositionResponse` (a strict schema with bounded sizes).
  - A primitive view must pass a minimal schema and name the expected resourceId.
  - Anything else becomes `INVALID_RESPONSE`.
  - Identity fields (role, resourceId, providerId) always come from the composite's own catalogue, not from the response.

## 3. Disclosure matrix

Categories:
- **A**: the customer's own rental and payment data.
- **B**: composition fulfilment data that the provider may disclose to its renter.
- **C**: the composite operator's internal commercial and security data. C is never disclosed.

| Field | Source | Category | Root (own rental) | Child nodes |
|---|---|---|---|---|
| rentalId | customer rental DB | A | ✔ | ✘ (component rental ids are C) |
| resourceId, role, kind, path | catalogue / manifest | B | ✔ | ✔ |
| providerId (normalized URL + "#" + payTo) | public manifest | B | ✔ | ✔ (no other URL appears) |
| manifestHash | reservation commitment | B | ✔ | ✔ (from the child's own view) |
| rentalStatus, compositeState, hold/start/expiry/end times | provider views / orchestration record | B | ✔ | ✔ |
| paymentStatus (category only) | provider payment status / component payment status | A (root), B (child) | ✔ | ✔ category only |
| Customer payments: txId, amount, evidence label | MCP journal + provider view (`get_payment_evidence`) | A | ✔ | — |
| Customer refund: status, amount owed | orchestration record | A | ✔ | — (a child composite's refund to its parent is C and is dropped) |
| Release obligations: role, state, `evidenceRecorded` | orchestration record | B | ✔ | ✔ (the evidence string itself is not returned) |
| Component renterKey, accessToken, idempotencyKey | orchestration DB (sealed) | C | ✘ | ✘ |
| Component payment txId, amount (procurement cost), payTo margin | orchestration DB | C | ✘ | ✘ |
| Component rental ids, provider/access URLs, DB ids | orchestration DB | C | ✘ | ✘ |
| Signed bytes, signing claims, authorization MACs, keys, keystores | journal / secrets | C | ✘ | ✘ |
| Other renters' rentals | provider DBs | C | ✘ | ✘ |
| Policy: limits, `paymentsAllowed`, reasons, allow-list **counts** | owner's `policy.json` (`get_policy`) | A (the owner's own policy) | ✔ | — |
| Policy: allow-list contents, policy hash | `policy.json` | not returned | ✘ | — |
| Composite operator's own policy and budget | composite config | C | ✘ | ✘ |

Tests:
- `apps/composite-provider/test/composition-011-1a.test.ts` asserts that none of the category C link fields appear in a response.
- The E2E visibility run checks every tool output, the transcript and the MCP logs against the run's real secret values.

## 4. MCP tools

All four tools have an `inputSchema`, an `outputSchema`, `structuredContent` that equals the text fallback, `readOnlyHint: true`, `destructiveHint: false`, an "Effects: none" description, and `mode: "MOCK"`. They are registered through the public SDK API only.

| Tool | Source | Notes |
|---|---|---|
| `list_rentals` | this home's secrets store + live `GET /rentals/:id` | Category is one of `active`, `pending`, `ended`, `refund`, `refused` or `unknown`. `unknown` means the provider did not answer and nothing is assumed. Filtered by category and paged by `nextCursor`. Only this home's agentRef and provider are visible. |
| `get_composition` | `GET /rentals/:id/composition` (composite) or the view (primitive, a single node) | The same node shape for both kinds. Also returns `summary` (leaves, activeLive, notConfirmed). |
| `get_payment_evidence` | MCP journal (`readExisting`, never created) + provider view | Journal label: `mock` (confirmed) / `mock_pending` / `none` / `unlabeled`. Provider `evidenceSource`: `mock` / `legacy_unlabeled` / null. Refund stage: `REFUND_DUE` / `REFUND_PENDING` / `REFUNDED`. An intent, a signature or a submission is never presented as confirmed. In MOCK mode, chain evidence is refused (`EVIDENCE_MODE_MISMATCH`). |
| `get_policy` | `policy.json` (`readExisting`, never created or changed) | `configured` / `missing` / `unreadable`, `paymentsAllowed`, reasons (`POLICY_MISSING`, `PROVIDER_NOT_ALLOWED`, `READ_ONLY_CAPABILITY`, …), limits, and allow-list counts. |

One named exception is recorded in `testnet-signer.test.ts`: the Gate A2 rule "no tool name contains sign/key/unlock/pay" now exempts exactly `get_payment_evidence`, by exact name. The same test asserts that the tool is registered read-only and that `read-tools.ts` reaches no coordinator, signer, activation, release, rotation or recovery call.

## 5. Read-only invariants and lazy transitions

- **The read tools never:** reserve, activate, create a payment intent, call the signer, submit, rotate tokens, release, refund, change the policy or trigger recovery.
  - They send only GET requests (tested).
  - Gate V4 compares payment-side counters before and after every read batch on the real topology: customer signatures, journal states, rentals, provider payments, access tokens, releases, facilitator settlements and settle calls, refund intents and refund events, and token rotations.
- **The composition endpoint** writes nothing to the orchestration store (tested by fingerprint).
- **Existing lazy transition (unchanged):** `RentalService.view` (`GET /rentals/:id`) applies the domain's time-driven `lazyTransition`:
  - HELD becomes EXPIRED once `holdUntil` has passed;
  - ACTIVE becomes ENDED once `exclusiveUntil` has passed, and that rental's tokens are revoked.

  The result depends only on the clock. Any read, or the next write, at that time produces the same state, so it is the time-driven transition and not a side effect caused by the query. No new GET side effect was introduced.

## 6. Known limitations

- `list_rentals` reads each rental's live state one by one, at most 50 per page.
- The total budget is 6 s per tree. With the demo depth (2) this is ample; a deeper tree with slow providers degrades to UNKNOWN nodes rather than waiting.
- The subtree of an unreachable composite child is not expanded. It appears as one UNKNOWN/STALE node. Its declared components exist in the catalogue's nested manifests but are not shown.
- A primitive root has `providerId: null` in the MCP, because the customer MCP knows the provider URL but no manifest identity.
- MOCK only. TESTNET and MAINNET values pass through unchanged, but they are not exercised until Gate E1.

## 7. Local dashboard (Task 011 Phase 1B)

Start it with `npm run dashboard`. Use the same environment as the customer MCP (`PAYG_PAYMENT_MODE=mock`, `PAYG_PROVIDER_URL`, `PAYG_MCP_HOME`, plus `PAYG_MCP_CAPABILITY`/`PAYG_DEVICE_URL` as for the MCP), and optionally `PAYG_DASHBOARD_PORT` (default 8790). Open the URL printed in `dashboard.ready`.

- **Data.** `apps/rental-mcp/src/dashboard/server.ts` is a thin layer over the same `RentalReader` that the MCP read tools use, with the same envelope:

  | Dashboard route | MCP read tool |
  |---|---|
  | `/api/rentals` | `list_rentals` |
  | `/api/rentals/:id/composition` | `get_composition` |
  | `/api/rentals/:id/payments` | `get_payment_evidence` |
  | `/api/policy` | `get_policy` |

  The E2E check asserts that each route returns the same result as its MCP tool. The page (`public/app.js`) renders those fields as they are and derives no status of its own:
  - ACTIVE is shown only for a LIVE node.
  - "Settled" is shown only for the `mock` label.
  - A STALE node reads "UNKNOWN — last seen X at T".
  - A node that was declared but never acquired is shown as such.
- **Refresh.**
  - It polls every 5 s and never overlaps: while a refresh is running, the next one is queued rather than sent in parallel.
  - Each refresh has a 4.5 s request timeout.
  - A manual Refresh button is available.
  - A failed refresh (network error, timeout, or a retryable error such as the provider being unreachable) keeps the last data and marks it **OUTDATED** in a banner and on every badge. While outdated, nothing is shown as plain LIVE.
- **Security.**
  - The dashboard binds to `127.0.0.1` only; any other host is refused at startup.
  - Only GET is allowed; any other method, HEAD included, returns 405 (`Allow: GET`).
  - A malformed percent-encoded rentalId returns 400 BAD_REQUEST; the process keeps running.
  - The Host header must be `127.0.0.1:<port>` or `localhost:<port>`, otherwise 403. This guards against DNS rebinding.
  - A cross-origin `Origin` returns 403, and no CORS headers are ever sent.
  - Static files come from a fixed allow-list.
  - Responses carry a strict CSP (`default-src 'none'`; scripts and styles only from the page itself), plus `no-store`, `nosniff`, no referrer and no framing.
  - Every response body passes through the redactor.
  - All page text is inserted with `textContent`; no HTML is ever built from data.
  - The loopback-only network guard is installed.
  - The home must already contain the MCP's store. The dashboard creates no files there.
- **Checks.** `apps/e2e/test/p1b-dashboard.test.ts` and `npm run demo:dashboard` (screenshots in `docs/demo/dashboard/`) cover Gates D1–D7 (Task 014; they include the Phase 1B gates B1–B4 and B6) on the real topology with headless Chromium. The browser is restricted to 127.0.0.1: any other request is aborted and recorded. `apps/rental-mcp/test/dashboard-present.test.ts` covers the presentation code for states the demo run never reaches (pending, unknown and rejected payments; refund stages).

### 7.1 Rental Operations Console (Task 014)

The same dashboard process, API and security controls, with a reorganised page. No backend field was added; the only server change is one more file (`/present.js`) on the static allow-list.

- `public/present.js` holds all wording and counting, as pure functions with no DOM and no fetch. `public/app.js` only renders. Both are ES modules from the page's own origin, so the CSP is unchanged.
- **Views.** One rental is in focus: the one last opened, otherwise the newest active rental.
  - *Overview*: metric strip, the agent's rentals, how to read the states, spending policy.
  - *Rentals*: the recursive tree with a node detail panel, a payment summary and the refund state.
  - *Payments*: payer side (the agent's journal), payee side (the provider's record), refund stages, policy.
  - *Activity*: lifecycle timeline.
  - The MOCK banner, runtime mode, overall status and last refresh time are always visible.

| Panel | Field shown | Source (read model) |
|---|---|---|
| Agent active rentals (**Global**: every rental of this agent) | rentals with category `active` | `list_rentals` `counts.active` |
| Resource nodes (this and every metric below: **Selected rental**) | nodes in the tree | `get_composition` `root` (count) |
| Composite / independent providers | distinct providerIds by kind | `get_composition` `summary.providers` |
| Provider availability | nodes LIVE / all nodes | `get_composition` node `freshness` |
| Release obligations pending | obligations `open` or `pending`; `done`/total | `get_composition` node `releaseObligations` |
| Payment | latest journal record's settlement label; refund stage | `get_payment_evidence` `customer[].settlement`, `refund.stage` |
| Overall status | PARTIAL tree, unreadable rental, failed refresh | `root.completeness`, `list_rentals` `freshness`, the page's own refresh state |
| Tree rows | role, resource, kind, provider, state, freshness, releases | `CompositionNode` fields, as is |
| Payment steps | authorized → signed → submitted → confirmed, with times | `customer[].history` (journal) |
| Provider record | kind, status, amount, evidence, confirmation, time, settlement id | `provider.payments[]` |
| Timeline | reservation, payment history, provider settlement, node activation / end, last observation of a non-LIVE node | `createdAt`, `history[].at`, `settledAt`, `activatedAt`, `endedAt`, `observedAt` |

- **Rules carried over:**
  - ACTIVE is shown only for a LIVE node; a non-LIVE node shows `UNKNOWN` with `STALE`/`UNKNOWN` freshness and a "not confirmed now" explanation.
  - "Settled (MOCK, simulated)" is shown only for the `mock` label.
  - A confirmed record without that label is "Unlabeled — not verified".
  - REFUNDED is shown as completed only when `refund.evidenceRecorded` is true; otherwise it is "Refund reported — no evidence recorded". The MOCK runtime never reaches REFUNDED.
  - Amounts use the verified denomination for ASA 10458941 (0.2 USDC), with base units alongside; any other asset is shown in base units with its ASA id.
- **Not shown, because the read model does not provide it:**
  - Payer and payee addresses. The journal's view omits them; the page names the two sides (agent journal, provider record) instead.
  - The moment a provider became unavailable or recovered. Only the current state and the last successful observation are recorded.
  - The moment a release was requested. Only each resource's end time and the obligation state are recorded.
  - Amounts and transaction ids of nested rentals. This is the disclosure rule in §3.
  - Any history across rentals: revenue, usage, adoption.
- Screenshots (1920×1080, the running app with the real topology) are in `docs/demo/dashboard/`, numbered 1–9:
  1. overview
  2. explorer
  3. provider detail
  4. payment evidence
  5. timeline
  6. outage with PARTIAL
  7. recovered
  8. failed refresh (OUTDATED)
  9. after release
