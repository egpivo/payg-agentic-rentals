# Task 011 — Implementation Roadmap (proposal)

Status: **plan only; nothing is implemented**. Each phase starts only after the owner approves it. Payments remain **MOCK** until a separately authorized Gate E1. Background: [audit](task-011-product-audit.md), [architecture](task-011-product-architecture.md). Earlier roadmap: [implementation-roadmap.md](implementation-roadmap.md).

Effort: S ≤ 1 day, M 2–4 days, L 1–2 weeks. Ordered by user-visible value ÷ effort.

## Phase 0 — Product honesty (first; blocks any dashboard or demo)

| Task | Scope | Reuse | New code | Deps | Acceptance | Effort | Risks | Gate |
|---|---|---|---|---|---|---|---|---|
| 0.1 Mock evidence labeling (Gap 1, P1) | In MOCK mode `get_rental` reports `evidenceSource:"mock"`, no explorer URL and no chain-looking round | `provider-instance.ts:47` `explorerTxUrl`, `service.ts:232,553` | Mode-aware explorer and evidence source; tests | none | No `lora.algokit.io` URL and no `"chain"` in any MOCK output; tests assert this; live paths unchanged | S | Touches the provider confirmation path; keep live confirm logic intact | Owner review (touches rental-server) |
| 0.2 `mode` on every MCP result + server instructions | `mode` field on all tool results; instructions state the mode | `server.ts` envelope | Field + instructions text | 0.1 | Every tool result carries `mode`; tests | S | Schema change for clients | Owner review |
| 0.3 Surface `POLICY_MISSING` / violations | `PAYMENT_REJECTED` details include reasons | `coordinator.ts:496` violations | Map into `details` | none | No-policy run returns `POLICY_MISSING` to the agent | S | Must not leak policy internals beyond reasons | Owner review |
| 0.4 `demo:up` writes a demo policy (or prints the exact step) | First activation works from a fresh demo | `topology.ts:395-411` `customerHome()` | Small script change | none | Fresh `demo:up` + MCP → activation succeeds | S | Demo policy must be clearly MOCK-only | Owner review |

## Phase 1 — Product presentation

| Task | Scope | Reuse | New code | Deps | Acceptance | Effort | Risks | Gate |
|---|---|---|---|---|---|---|---|---|
| 1.1 Read-only MCP tools | `list_rentals`, `get_composition`, `get_payment_evidence`, `get_policy` | journal, `storyline.ts:141-260`, manifest endpoint | 4 read tools + outputSchema + Effects | Phase 0 | Agent can answer "what did I rent/pay, and the full tree" via MCP; all results mode-labelled | M | Exposing internal ids; redact | Phase 1 approval |
| 1.2 Owner-scoped read API | Local HTTP on the customer side: rentals, tree, evidence, policy | Same sources as 1.1 (shared code) | Small read-only server | 1.1 | No write routes; no secrets in responses; loopback only | M | Scope creep into management | Phase 1 approval + read-API scope decision |
| 1.3 Dashboard MVP | Rental tree + Transactions/evidence viewer, fixed MOCK banner | `docs/demo/d2-run-*.json` as fixtures; LongTail design tokens (concept) | Small static SPA | 1.2 (or fixtures first) | Renders D2 runs; banner always visible; never shows "settled" unless the backend says so | M | Visual polish creeping into the timeline | Phase 1 approval |
| 1.4 Discovery/refusal quality | Keep quote fields; human units; refusal details (fresh quote, valid durations, valid ops) | `provider-client.ts:9-22`, `reservations.ts:225` | Schema and mapping changes | 0.2 | Probe transcript shows actionable refusals | S–M | Changes MCP output shape | Owner review |
| 1.5 Public record page | Project card in LongTail style, "mock payments" prominent | egpivo.dev pattern | Content only | 1.3 | Owner-approved text; no live claims | S | Overclaiming | Owner approval |

## Phase 2 — AI integration

| Task | Scope | Reuse | New code | Deps | Acceptance | Effort | Risks | Gate |
|---|---|---|---|---|---|---|---|---|
| 2.1 Remote Streamable HTTP MCP + OAuth | `/mcp`, RFC 9728 metadata, scopes `payg.read/rent/pay` fail-closed, per-principal tools | LongTail `src/mcp/http.ts`, `auth0.ts`, `capability.ts` (pattern) | Transport + auth layer | Phase 1; auth provider decision | ChatGPT and Claude connect via OAuth to a **MOCK** deployment; unauthorized → 401 with metadata | L | First internet exposure; secret handling | Owner approval + hosting decision |
| 2.2 Codex + Claude Code packaging | Plugin/skill + Codex TOML for local stdio | LongTail plugin and adapter layout | Manifests, skill | 1.1 | Documented setup works end to end in MOCK | S | Client config drift | Owner review |
| 2.3 MCP Apps rental view | `ui://payg/rental-v1.html`: tree + receipt, text fallback, zero-network CSP, read-only bridge | LongTail `register.ts`, `connect.ts` (pattern) | Widget | 1.1 | Works in a reference host; text fallback complete | M | Host support varies | Owner decision (Phase 1 or 2) |
| 2.4 Per-client honest status matrix | Doc: ChatGPT / Claude / Claude Code / Codex / Grok × works/untested/not possible | LongTail `docs/MCP_APPS.md` | Doc + manual test log | 2.1–2.3 | Every "works" cell backed by a recorded test | S | Stale claims | Owner review |
| 2.5 `cancel_rental` | Cancel HELD rentals | `app.ts:97` | One tool | 1.1 | HELD → cancelled; idempotent | S | — | Owner review |

## Phase 3 — Provider ecosystem and real-payment readiness

| Task | Scope | Reuse | New code | Deps | Acceptance | Effort | Risks | Gate |
|---|---|---|---|---|---|---|---|---|
| 3.1 Provider SDK + conformance kit | Package `RentalProtocol` + config + tests | `rental-server`, `provider-config`, `launch-providers` | SDK packaging, conformance suite | Phase 2 | A new provider passes conformance in MOCK | L | API freeze too early | Owner approval |
| 3.2 External provider onboarding | One external provider in a MOCK sandbox | 3.1 | Onboarding doc + identity registration | 3.1 | External provider rents end to end in MOCK | M | Trust, support load | Owner approval |
| 3.3 Provider identity & authorization | Signed manifests, registered provider keys | manifest + `manifestHash`, `resaleAllowed` | Registry | 3.2 | Unsigned/unknown provider refused | M | Key management | Owner approval |
| 3.4 Human approval for real payments | Browser approval, single-use token above a threshold | LongTail D32 pattern; GuardedSigner **unchanged** | Approval endpoint | 2.1 | No real payment without approval; tests | M | UX friction | **Gate E1 (separate, explicit)** |
| 3.5 TESTNET mode end to end | Real TestNet settlement with mode labels | Phase 0 testnet procedure docs | Config only, ideally | 3.4 | TESTNET labelled everywhere; reconciliation passes | M | Funds, keys | **Gate E1** — not authorized |
| 3.6 Production deployment prep | Hosting, monitoring, incident runbook | `docs/operations/` | Infra | 3.5 | Owner sign-off checklist | L | Ops burden | Separate production gate |

## Unresolved decisions for the owner

1. **Dashboard hosting:** Cloudflare Worker like LongTail, or local-first (loopback) for Phase 1? Recommendation: local-first.
2. **Auth provider** for remote MCP: Auth0 (reuse the LongTail setup) or another?
3. **Which AI client first:** Claude Code (works today over stdio) or ChatGPT (needs 2.1)? Recommendation: Claude Code, then ChatGPT.
4. **MCP Apps view:** Phase 1 or Phase 2? Recommendation: Phase 2, after the read tools exist.
5. **Scope of the owner-scoped read API:** customer-only, or also composite operators' views?
6. Approve Phase 0 changes to `rental-server` evidence labeling (touches the provider confirmation path, not payment core).
7. Whether `renewal` is in scope before Phase 3.
8. Gate E1 remains **not authorized**. Any TESTNET work needs a separate explicit decision.
