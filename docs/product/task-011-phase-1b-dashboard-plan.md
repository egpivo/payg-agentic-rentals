# Task 011 Phase 1B — Local Dashboard: Design and Plan (for owner review)

Status: **design and plan only.** Implementation starts after owner review. Payments stay **MOCK**. Gate E1 is not authorized.

Goal: show what a customer rented through an agent, using the Phase 1A read model and the **live runtime**, never static JSON. The page covers:
- the recursive tree;
- each provider's state;
- payment evidence;
- refund and release obligations;
- a fixed MOCK label.

## 1. Architecture (smallest thing that works)

```
browser (localhost) ──GET──▶ dashboard server (127.0.0.1, in-process with a RentalReader)
                                 │ same RentalReader as the MCP read tools (read-tools.ts)
                                 ├── this MCP home: secrets store, journal, policy.json (read only)
                                 └── provider: GET /rentals/:id, GET /rentals/:id/composition
```

- **Process:** `npm run dashboard` starts one small Node process.
  - It takes the same configuration as the customer MCP: `PAYG_MCP_HOME`, `PAYG_PROVIDER_URL` and `PAYG_PAYMENT_MODE=mock`. Live mode is refused, as in D1.
  - It constructs the **same** `RentalReader` the MCP uses. There is no second implementation of any status.
- **Routes:** GET only. Every other method returns 405. The responses are exactly the read-tool envelopes (`{ok, mode, data}`).

  | Route | Same as tool |
  |---|---|
  | `/api/rentals?category=&cursor=` | `list_rentals` |
  | `/api/rentals/:id/composition` | `get_composition` |
  | `/api/rentals/:id/payments` | `get_payment_evidence` |
  | `/api/policy` | `get_policy` |
  | `/` | serves the static page assets |

- **Network:**
  - Binds to 127.0.0.1 only; a non-loopback bind is refused, as in D1.
  - A `Host` header check guards against DNS rebinding.
  - No CORS.
  - The loopback-only network guard is installed.
- **Page:** static HTML/JS/CSS with no build framework, unless one becomes clearly necessary. Data refreshes by polling (default 5 s, manual refresh available); there is no push channel.

## 2. Screens

1. **Rentals:** a list with category chips (active / pending / ended / refund / unknown) and the freshness of each row.
2. **Rental detail (main screen):**
   - **Recursive tree** with expandable nodes. Each node shows:
     - role and resource, provider, kind (primitive or composite);
     - state, plus a freshness badge (LIVE / STALE / UNKNOWN with the reason);
     - payment category, times, and release-obligation state.
   - A PARTIAL banner whenever any branch is not LIVE.
   - Node detail panel: every field of the node, including `lastObservedStatus` and `observedAt`.
   - **Payments panel:** the customer's journal entries (label `mock` / `mock_pending` / `none` / `unlabeled`, with history) and the provider's records (`evidenceSource`).
   - **Refund panel:** the stage (REFUND_DUE / REFUND_PENDING / REFUNDED) and the amount owed.
   - **Summary line:** leaves, how many are active now, and how many are not confirmed.
3. **Policy:** configured or not, payments allowed or not, reasons, limits, allow-list counts.
4. **Fixed MOCK banner** on every screen: "Simulated payments: no blockchain transaction, no explorer links".

Display rules, all taken from the read model and never re-derived:
- **ACTIVE:** shown only when `rentalStatus === "ACTIVE"` and `freshness === "LIVE"`.
- **"Settled":** shown only for the `mock` label.
- **STALE:** the node shows "last seen X at T" and never shows X as the current state.

## 3. Acceptance gates (for the implementation PR)

| Gate | Check |
|---|---|
| B1 Live data | Against the real topology (`demo:up` or the E2E harness), the page's API responses equal the MCP tool outputs for the same home. The page reflects state changes (activate → release) without a restart. |
| B2 Failure display | Provider timeout or offline → that node is shown UNKNOWN, the banner says PARTIAL, and nothing on the page is ACTIVE for that node. Refund stages and mixed release obligations are shown. |
| B3 Security | Loopback only, verified by the OS listener check. Wrong Host → 403. Non-GET → 405. No secrets in any response or log (secret scan against the run's real values). |
| B4 Zero side effects | The V4 counters are unchanged across a dashboard session of page loads and polling. |
| B5 Regression | Full suite, `demo:e2e` and `demo:visibility` pass. Payment core and GuardedSigner diff 0. |
| B6 Rendering check | A headless browser loads the page against the live topology, checks the tree, the MOCK banner and the PARTIAL banner, and saves screenshots (local tool only; no external network). |

## 4. Plan

| Step | Content | Effort |
|---|---|---|
| 1 | Dashboard server (routes over the existing `RentalReader`, loopback, Host check, GET only) + tests | 0.5 day |
| 2 | Page: rentals list, tree with expandable nodes, payments, refund, policy, MOCK banner | 1–1.5 days |
| 3 | E2E: dashboard against the real topology (B1–B4); headless rendering check (B6) | 0.5–1 day |

One Draft PR. Target: before the Dec 24 checkpoint, if review allows.

## 5. Out of scope

Write actions (pay, activate, release, modify), authentication and remote hosting, deployment, MCP Apps embedded views (Phase 2), renewal and cancellation tools, TestNet and MainNet.

## 6. Decisions for the owner

- **B-D1 — process model.** Options:
  - (a) A separate `npm run dashboard` process on the customer home. Recommended: simple, and it keeps the MCP stdio process unchanged.
  - (b) Serve the dashboard from inside the MCP process. This saves a process, but mixes HTTP into the stdio server.
- **B-D2 — refresh.** Polling every 5 s (recommended) or manual only.
- **B-D3 — headless rendering check (B6).** Recommended: use Playwright, local only. It would be a new devDependency, so it needs your approval.
