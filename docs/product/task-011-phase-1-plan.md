# Task 011 Phase 1 — Implementation Plan (for owner review)

Status: **plan only.** Implementation starts after the owner approves this plan and the decisions in §6. Payments stay **MOCK**. Gate E1 is not authorized.

Goal: someone who has not read the code can install PAYG in an AI client, rent a composite through an agent, and *see* what they rented, the full recursive tree, what was paid, and what is still owed, with MOCK clearly labelled.

Non-goals for Phase 1: remote MCP, OAuth, hosting or deployment, embedded MCP Apps UI (Phase 2), renewal, new payment features, any change to `apps/rental-mcp/src/payments/` or GuardedSigner.

## 1. Deliverables (in build order)

| # | Deliverable | Where | Acceptance |
|---|---|---|---|
| P1.1 | **Composition read endpoint** (protocol addition, needs decision D1) | `apps/composite-provider` | `GET /rentals/:id/composition` with `X-Renter-Key`. Returns this level and its component rentals, and recurses into components that are composites. Redacted (no access tokens, keys or renter keys); mode-labelled; read-only; 404/401 for a wrong renter key |
| P1.2 | **Four read-only MCP tools** | `apps/rental-mcp/src/read-tools.ts` (new), registered in `server.ts` | `list_rentals`, `get_composition`, `get_payment_evidence`, `get_policy`. All carry `readOnlyHint: true`, have an outputSchema, return `mode:"MOCK"`, and expose no secrets. They work without network to anything other than the configured provider |
| P1.3 | **Local read API** | `apps/rental-mcp/src/cli/dashboard.ts` (new): `npm run dashboard` | Loopback only (127.0.0.1, refuses other binds, as in D1). GET routes only, every other method → 405. Serves the same view functions as P1.2 (shared code, not a second implementation) |
| P1.4 | **Dashboard MVP** | `apps/dashboard/` (static HTML/JS, no build framework unless needed) | Pages: Rentals · Rental tree · Payments & evidence · Obligations (refund/release) · Providers. Fixed MOCK banner. Shows only states the backend reports; never invents "settled" |
| P1.5 | **Claude Code plugin + Codex config** | `integrations/claude-code/`, `integrations/codex/` | Documented setup. From a fresh `demo:up`, Claude Code can list → reserve → activate → view the tree → release in MOCK. The same for Codex via stdio config. A recorded transcript per client |

ChatGPT and Grok need remote MCP (Phase 2); they are evaluated there, not built here.

## 2. Data sources (reuse, read-only)

| View | Source today | Change needed |
|---|---|---|
| My rentals | reservations state in `PAYG_MCP_HOME` + `GET /rentals/:id` (renter key) | none |
| Payments / evidence | `PaymentJournal` snapshot read (`journal.ts`, read-only, no lock-holding writes) + Phase 0 evidence labels | none in payments/ (call only) |
| Policy | `policy.json` (already parsed by `payments/policy.ts`) | none; report limits and remaining budget only |
| Recursive tree | **only in each composite's orchestration DB** (`storyline.ts` reads it directly in tests). No renter-facing endpoint exists | **P1.1** |
| Declared structure | `GET /resources/:id/manifest` | none |
| Obligations | composite orchestration DB (refund/release obligations) | via P1.1 |

## 3. Security boundaries

- No write path anywhere in Phase 1: no pay, activate, release or modify in the API or dashboard. MCP mutation tools are unchanged.
- `secrets.json`, keystores, access tokens and renter keys never appear in any read result (test: the existing secret scan runs over every read-tool output and API response).
- Read API: loopback only; Host-header check (DNS-rebinding guard); no CORS; GET only.
- Composition endpoint: authorized by the parent's renter key. A composite queries its components with *its own* renter keys, and returns only what its own renter may see.
- MOCK: Phase 0 rules hold. No explorer URL, no round, no `evidenceSource:"chain"`.

## 4. Tests and gates

- Unit: each read tool (happy, empty home, wrong renter key, tampered record, MOCK label).
- E2E: extend `demo:e2e` with a step that calls all four read tools and the read API after the B happy path and after drills B/C. The tree must match the existing `storyline.tree()` ground truth level by level.
- Network: no new outbound destinations (the existing network guard and listener checks cover the API).
- Payment-core diff stays 0 (`git diff 1d05be5 -- apps/rental-mcp/src/payments/`).
- **Gate P1-A:** P1.1 + P1.2 merged. **Gate P1-B:** P1.3 + P1.4. **Gate P1-C:** P1.5 with recorded client transcripts.

## 5. PRs and estimate

| PR | Content | Effort |
|---|---|---|
| 1 | P1.1 composition endpoint + P1.2 read tools | 2–3 days |
| 2 | P1.3 read API + P1.4 dashboard | 2–3 days |
| 3 | P1.5 Claude Code plugin + Codex config + transcripts | 1 day |

This targets the Dec 24 checkpoint for PR 1 and leaves room before the Dec 30 submission target.

## 6. Decisions for the owner

- **D1 — composition endpoint (P1.1).** The recursive tree cannot be shown to a renter without a new provider endpoint. Options:
  - (a) Add `GET /rentals/:id/composition` (recommended). It is additive, read-only and renter-key-gated.
  - (b) Show only the declared manifest tree plus the customer's own rental. This means no live component states and no obligations, which undercuts the Rentals-of-Rentals demo.
- **D2 — dashboard data path.** The dashboard reads through the local read API (recommended), which serves live data. Static D2 transcripts remain fixtures for tests only.
- **D3 — first clients.** Claude Code first, then Codex (both local stdio). ChatGPT and Grok are deferred to Phase 2.
