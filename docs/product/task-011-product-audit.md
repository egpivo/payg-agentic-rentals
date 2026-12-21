# Task 011 — PAYG Product & UX Audit

Status: **audit only**. No application code, MCP tools or payment core were changed. Payments in everything below are **MOCK** (simulated). Gate E1 is **not authorized**.

Companion documents:
[architecture](task-011-product-architecture.md) ·
[roadmap](task-011-implementation-roadmap.md)

## 0. Scope and commits inspected

| Subject | Repo / location | Commit | Notes |
|---|---|---|---|
| PAYG | `egpivo/payg-agentic-rentals` `main` | `215134f` | Clean clone, `npm ci`, live mock topology probed over stdio MCP |
| LongTail (primary) | `egpivo/longtail-exit-radar`, worktree `feat/mcp-apps-research-report` | `36f3b38` | Main source of the findings in Task A |
| LongTail | same repo, checkout on `docs/analytics-architecture-review` | `85dc007` | Not `main` |
| LongTail | worktree `feat/research-terminal-ui` | `6992247` | UI comparison |
| LongTail | worktree, detached (deployed build, "#32") | `dc8f5e5` | Superset of the MCP Apps UI |
| LongTail AI | `egpivo/longtail-ai` | `f848bd3` | LICENSE only; nothing to audit |
| Public site | `https://egpivo.dev` `/crypto`, `/crypto/longtail` (public HTML) | — | Read-only fetch |
| Local `egpivo/site` | Astro 7 | `353e164` | Contains **no** LongTail pages |

**Could not be verified:** which repo builds the live egpivo.dev site; LongTail behaviour inside ChatGPT or Claude Chat (LongTail's own docs say "not deployed, not tested"); LongTail worktrees `e2e-v1`, `track-a`, `track-b` (not inspected).

## 1. Task A — LongTail as the reference product

Paths are relative to the LongTail repo. Full evidence: [Appendix C](#appendix-c--longtail-evidence-paths).

1. **Website presentation.** egpivo.dev shows a record card for each project (question-first headline, tech chips, status label such as `experimental`/`archived prototype`, explicit limitations: "No wallet, no signing"). The product app is a Vite + React 18 SPA served as Worker static assets: Radar, Token, Research, Reports and Agent pages (`web/router.tsx`). It has a dark "research terminal" design system with an explicit `--unknown` colour (`web/styles.css`). The Agent page separates **LIVE** from **PLANNED** steps (`web/pages/AgentPage.tsx`).
2. **AI ↔ backend.** One Cloudflare Worker serves the SPA, `/api`, remote MCP `/mcp` (Streamable HTTP, stateless, `src/mcp/http.ts`), RFC 9728 protected-resource metadata and `/approvals/*`. Auth is Auth0 JWT; scopes map fail-closed to capabilities, with an `azp` allowlist (`src/mcp/auth0.ts`, `src/mcp/capability.ts`). A local stdio MCP uses the same provider. Client manifests: a Claude Code plugin plus skill (working). Codex and Grok TOML exist but are marked NOT USABLE YET.
3. **MCP tool organization.** Nine tools in three groups: domain `longtail.*`, control plane `cordis.*` (`resolve_capabilities`, `record_execution_trace`) and `harness.*` approval. Each description carries an **"Effects:"** clause. Annotations are honest. Tools are exposed per principal (`toolsFor`). Results use a `{ok,data|code}` envelope, and error codes map to HTTP statuses (`src/mcp/provider.ts`, `src/mcp/remote.ts`).
4. **Visual results.** An MCP Apps widget (`web/mcp-app/reportApp.ts`) shows tabbed sections (Conclusion, Evidence status, Provenance, Uncertainty and gaps). The SPA has hand-rolled SVG charts. One report model renders to Markdown, HTML and JSON (`web/lib/exitReport.ts`).
5. **Evidence and history.** A per-principal journal records each run (`runId`, status, raw observations, secret scrubbing; `src/mcp/journal.ts`). Traces are re-derived server-side ("client accounting is not accepted", `src/mcp/traces.ts`). There is **no "my runs" list page**: `/reports` opens a dropped JSON file.
6. **Interactive UI with the conversation.** `registerAppTool` uses the versioned `ui://longtail/research-report-v1.html`, `structuredContent` plus a full Markdown text fallback, and an all-empty CSP (no network). Bridge actions are capability-gated: `sendMessage`, `updateModelContext`, and `callServerTool` restricted to **read-only** tools (`web/mcp-app/connect.ts`, `src/mcpApps/register.ts`). Human approval happens out-of-band in the browser, with OIDC+PKCE and a single-use `approvalToken` (`src/harness/humanApproval.ts`).
7. **Reusable for PAYG.** Remote HTTP MCP + OAuth PRM + scope→capability fail-closed; per-principal tool exposure; the "Effects:" convention; the MCP Apps pattern (versioned `ui://` resource, text fallback, zero-network CSP, read-only bridge); host-independent human approval; server-derived accounting; per-client status matrix; design tokens including the `unknown` state and the LIVE/PLANNED split; an honest public record page.
8. **Do not copy.** Research semantics (radar, LOO, LLM prose); the "never signs" stance (PAYG does sign; it needs payment invariants instead); one-shot per-call approval (PAYG needs mandates and spend caps per rental and per depth); the single global Durable Object and file journal; the drop-a-file reports page (PAYG must read authoritative records); a string-HTML widget for a recursive tree; hackathon-era framing.

### LongTail vs PAYG

| Area | LongTail implementation | PAYG current state | Recommended approach |
|---|---|---|---|
| Hosting | One Cloudflare Worker: SPA + `/api` + `/mcp` + `/approvals` | Local processes on 127.0.0.1 only; no deployment | Stay local-first for Phase 1; decide hosting later (owner decision) |
| MCP transport | Streamable HTTP (stateless) + stdio | stdio only (`apps/rental-mcp/src/main.ts:66`) | Keep stdio; add remote HTTP in Phase 2 |
| Auth | Auth0 OAuth, RFC 9728, scopes → capabilities fail-closed | Local `agentRef` + per-rental renterKey; no auth layer | Reuse the pattern; scopes `payg.read`, `payg.rent`, `payg.pay` |
| Clients | Claude Code plugin works; Codex/Grok config only; Chat untested | Claude Code / Desktop / Codex via local stdio; ChatGPT impossible | Publish an honest per-client status matrix |
| Tool grouping | domain / control plane / approval | 7 flat lifecycle tools | Group by lifecycle stage; add a few read tools (see architecture C1) |
| Tool descriptions | "Effects:" clause, LIVE prefix | Good idempotency text; no effects or mode | Add "Effects:" and a MOCK/TESTNET/MAINNET mode on every result |
| In-chat UI | MCP Apps widget + Markdown fallback | None | Rental-tree / receipt widget, read-only (Phase 1b/2) |
| Evidence | Per-principal journal, server-derived traces | Journal, SHA-linked chain, ledgers, but only via CLI/DB | Read-only aggregator + `get_payment_evidence` |
| Approval | Browser OIDC approval, single-use token | Local policy file + GuardedSigner | Keep policy; add human approval before any real payment |
| Web dashboard | Radar/Token/Reports pages, file-drop reports | None | Read-only rental tree + transactions viewer with a MOCK banner |
| Public page | Record card with limitations | Repo docs only | Same format; "mock payments" stated prominently |

## 2. Task B — Product acceptance as seen by an external AI user

**Method.** The real D2 topology (`apps/e2e/src/topology.ts`: mock facilitator, 3 primitives, Composite B, Composite A on 127.0.0.1) was driven through the real customer MCP binary (`PAYG_PAYMENT_MODE=mock`) with the official MCP SDK stdio client. There were two runs: with the owner-written policy and without one. No live mode, no TestNet, no keys read.

**Headline.** The backend is deep. The agent sees a thin, flat slice of it, and **the slice that is visible presents mock settlement as TestNet chain evidence**.

### 2.1 Three-way gap (A backend / B MCP / C website)

| Area | A. Backend can do | B. MCP exposes | C. Website |
|---|---|---|---|
| Discovery | Catalogs; composite `quoteId`, `manifestHash`, `expiresAt`; nested manifest (`composite-provider/src/instance.ts:100`) | `list_resources`/`get_resource`; quote and manifest fields stripped (`rental-mcp/src/provider-client.ts:9-22`) | none |
| Quote / reserve | TTL, `QUOTE_CHANGED`/`MANIFEST_CHANGED` with a fresh quote | `reserve_resource`; refusals collapsed to generic text, fresh quote dropped (`reservations.ts:225`) | none |
| Pay / activate | Policy → intent → GuardedSigner → submit → reconcile, with full state history | `activate_rental` returns `txId`, `replayed`; only the customer→A payment is visible | none |
| Composition | 6 settlements per customer rental; links, events, obligations in the orchestration DB | **None** (leaks only as nested `component` in operate results) | none |
| Operate | Role paths via gateways | `operate_device` works; a bad op gives no list of valid ops | none |
| Release / refunds | Obligations, refund intents, accounting | `release_rental` returns `ENDED` only | none |
| Evidence | Facilitator ledger with `signedTxnSha256`, provider events, D2 transcripts | `payments[]` with `evidenceSource:"chain"` and a TestNet explorer URL **for a mock settlement** | none |
| History | `payments.json` journal (`npm run mcp:journal`) | No listing tool | none |
| Cancel / renew | `POST /rentals/:id/cancel`, `/renewals` (`rental-server/src/app.ts:82-97`) | No tools | none |
| Mode | `PAYG_PAYMENT_MODE=mock` enforced; facilitator reports `mode:"mock"` | **No mock marker anywhere** (stderr only) | none |
| Transport | stdio | stdio; ChatGPT cannot connect | none |

### 2.2 Capability matrix — current vs proposed

| Capability | Backend | MCP | User-visible | Proposed |
|---|---|---|---|---|
| List / inspect resources | ✅ | ✅ | agent only | Add quote fields + human units (Phase 1) |
| Composite manifest / component tree | ✅ | ❌ stripped | ❌ | `get_composition` + dashboard tree |
| Quote id / expiry / QUOTE_CHANGED | ✅ | ⚠️ code only | ❌ | Pass the fresh quote through in `details` |
| Reserve (idempotent) | ✅ | ✅ | agent | keep |
| Cancel a hold | ✅ | ❌ | ❌ | `cancel_rental` (Phase 2) |
| Pay and activate (policy-gated) | ✅ | ✅ | agent (txId) | keep; add mode marker |
| Policy explanation / limits left | ✅ | ⚠️ `POLICY_DENIED` only | ❌ | Surface `POLICY_MISSING`; `get_policy` |
| Payment state history | ✅ journal | ❌ | CLI only | `get_payment_evidence` |
| Sub-payments A→B→primitives | ✅ | ❌ | DB / `/_mock/evidence` | `get_composition` + transactions page |
| Operate | ✅ | ✅ | agent | Return valid ops on error |
| Release | ✅ | ✅ | agent | keep |
| Obligations / refunds | ✅ | ❌ | DB only | In `get_composition` |
| Renewal | ✅ | ❌ | ❌ | Deferred (Phase 2+) |
| List my rentals | ✅ | ❌ | ❌ | `list_rentals` |
| Recovery outcome | ✅ | implicit | stderr | Report in `list_rentals` status |
| Mode labeling | ✅ config | ❌ | ❌ **misleading** | `mode` on every result (Phase 0) |
| Server instructions / outputSchema | n/a | ❌ | ❌ | Phase 1 |
| Remote HTTP MCP + auth | ❌ | ❌ | ❌ | Phase 2 |
| SHA-linked evidence bundle | ✅ | ❌ | static JSON in `docs/demo/` | Evidence viewer |

### 2.3 Ranked gaps

| # | Gap | Severity | Evidence |
|---|---|---|---|
| **1** | **Mock settlement presented as TestNet chain evidence.** `get_rental.payments[]` reports `evidenceSource:"chain"`, a fake `confirmedRound:2000001` and `explorerUrl: https://lora.algokit.io/testnet/transaction/<mock txId>`, and nothing says "mock". **Must be fixed before any dashboard or demo** (owner rule: never present simulated as live). | **P1 product honesty** | `apps/rental-server/src/provider-instance.ts:47` (default `explorerTxUrl`), `apps/rental-server/src/service.ts:232` (used), `apps/rental-server/src/service.ts:553` (`confirmFromChain` → `"chain"`) |
| 2 | ChatGPT cannot connect: stdio only, no HTTP or OAuth | P1 reach | `apps/rental-mcp/src/main.ts:8,66` |
| 3 | Recursive composition (the differentiator) is invisible | P1 value | `provider-client.ts:9-22,53-66`; `composite-provider/src/instance.ts:100` |
| 4 | No history / `list_rentals` | P2 | no tool in `apps/rental-mcp/src/server.ts` |
| 5 | Policy denials opaque; `POLICY_MISSING` only in stderr; `demo:up` writes no policy | P2 honesty/UX | `coordinator.ts:496`; `payments/policy.ts:127`; `demo-up.ts` |
| 6 | Provider refusal detail dropped (fresh quote, valid durations) | P2 | `reservations.ts:225` |
| 7 | Obligations, refunds, downstream release invisible | P2 | `apps/e2e/src/storyline.ts:165-187` |
| 8 | No cancel-hold / renewal; `release_rental` on HELD → misleading `NOT_ACTIVE` | P3 | `rental-server/src/app.ts:82-97` |
| 9 | No server instructions, resources, prompts or `outputSchema`; base units and epoch times only | P3 | Appendix A |
| 10 | Internal component `rentalId`s leak inconsistently in operate results | P3 | Appendix B (operate) |
| 11 | Identity, binding and mode not introspectable | P3 | `rental-mcp/src/main.ts:58-65` |

Paths in the table are shortened. `reservations.ts`, `provider-client.ts`, `server.ts` and `main.ts` are under `apps/rental-mcp/src/`.

## 3. What works (verified live, MOCK mode)

- Full lifecycle via MCP: list → get → reserve → activate → operate (composite and direct paths) → release.
- `reserve_resource` idempotency; same `requestId` with other arguments → `CONFLICT`.
- `activate_rental` replay returns `replayed:true` and **does not pay twice** (one signature).
- `release_rental` is idempotent; `NO_CREDENTIAL` isolation holds.
- A consistent error envelope `{ok,code,message,retryable,details}` arrives as both `structuredContent` and text; annotations are accurate.
- No secrets in any output (`accessToken:"stored_locally"`).
- The facilitator ledger holds 6 settlements per customer rental (whole subtree) with `signedTxnSha256`, labelled `mode:"mock"` at `/_mock/evidence`.

This is a **technically complete mock MVP**. It is not a production or commercial product.

---

## Appendix A — `tools/list` (actual)

Server `{"name":"payg-rental","version":"0.1.0"}`; capabilities `{"tools":{"listChanged":true}}`; instructions: none; `resources/list` and `prompts/list` → `-32601 Method not found`.

```json
{"name": "list_resources", "description": "List rentable resources with price options and current availability. Read-only.", "annotations": {"readOnlyHint": true, "openWorldHint": true}}
{"name": "get_resource", "description": "Get one resource: prices, payment asset, payTo, hold time, refund policy (none) and operations. Read-only.", "annotations": {"readOnlyHint": true, "openWorldHint": true}}
{"name": "get_rental", "description": "Get the status and payment evidence of a rental this MCP reserved. The stored credential is attached automatically.", "annotations": {"readOnlyHint": true, "openWorldHint": true}}
{"name": "reserve_resource", "description": "Place a short HOLD on a resource (no payment, no signing). requestId is YOUR stable id ... Same requestId with other arguments → CONFLICT.", "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true}}
{"name": "activate_rental", "description": "Pay for and activate a rental this MCP reserved. Payment goes through the local spending policy and guarded signer; ... Idempotent per rentalId ... PAYMENT_PENDING means the outcome is unknown ...", "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true}}
{"name": "operate_device", "description": "Run an operation on the device of an ACTIVE rental. ... For a composite rental name the component path, e.g. \"event/av/power_on\".", "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": true}}
{"name": "release_rental", "description": "End an active rental early (no refund). Idempotent: repeating the call returns the same result.", "annotations": {"readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": true}}
```

## Appendix B — Transcripts (addresses, txIds, rentalIds truncated)

Happy path, policy present:

```
→ reserve_resource {"requestId":"probe-req-bad1","resourceId":"campaign-01","durationSec":60}
← isError {"code":"INVALID_DURATION","message":"the provider refused this request; use a new requestId to try again"}
→ reserve_resource {"requestId":"probe-req-0001","resourceId":"campaign-01","durationSec":180}
← {"rentalId":"rnt_f6f2ba5c…","state":"HELD","amount":"200000","holdUntil":1797826024,"replayed":false}
→ activate_rental {"rentalId":"rnt_f6f2ba5c…"}
← {"state":"ACTIVE","paymentId":"act-19c8…","txId":"4G4TRY…","accessToken":"stored_locally","replayed":false}
→ activate_rental (repeat)  ← same, "replayed":true
→ get_rental
← {"state":"ACTIVE", "payments":[{"kind":"activation","status":"confirmed","amount":"200000",
    "confirmedRound":2000001,"evidenceSource":"chain",
    "explorerUrl":"https://lora.algokit.io/testnet/transaction/4G4TRY…"}],
   "attestation":{"source":"provider","onChain":false}}      ← MOCK presented as chain (Gap 1)
→ operate_device {"operation":"event/av/power_on"}
← {"result":{"operation":"av/power_on","component":"av","componentStatus":200,
    "result":{"operation":"power_on","result":{"vpp":3.48,...},"rentalId":"rnt_fc5efd3c…"}}}
→ operate_device {"operation":"bogus/op"}  ← {"code":"UNSUPPORTED_OPERATION","message":"the device refused the operation"}
→ release_rental  ← {"state":"ENDED","endReason":"released","replayed":false}; repeat → "replayed":true
→ reserve_resource {"requestId":"probe-req-0001", "durationSec":999}  ← {"code":"CONFLICT"}
```

No `policy.json` in `PAYG_MCP_HOME`: activation fails with `PAYMENT_REJECTED / POLICY_DENIED`. The real cause appears only on stderr:

```
{"level":"warn","event":"payment.denied","paymentId":"act-60e5…","reasons":["POLICY_MISSING"]}
```

Out-of-band evidence (not reachable through MCP):

```
npm run mcp:journal → history proposed→authorized→signed→submitted→confirmed, signerId "mock-ephemeral"
GET <compositeA>/rentals/<id> without X-Renter-Key → {"error":"UNAUTHORIZED","message":"X-Renter-Key required"}
GET <facilitator>/_mock/evidence → mode=mock, settlements=6 (customer→A + whole subtree), each with signedTxnSha256
```

## Appendix C — LongTail evidence paths

Relative to the `longtail-mcp-apps` worktree (`36f3b38`):
`src/entry.ts`, `src/worker.ts`, `wrangler.jsonc`, `src/mcp/http.ts`, `src/mcp/auth0.ts`, `src/mcp/capability.ts`, `src/mcp/remote.ts`, `src/mcp/provider.ts`, `src/mcp/state.ts`, `src/mcp/journal.ts`, `src/mcp/traces.ts`, `src/harness/humanApproval.ts`, `src/mcpApps/register.ts`, `src/mcpApps/reportPayload.ts`, `web/mcp-app/reportApp.ts`, `web/mcp-app/connect.ts`, `web/router.tsx`, `web/styles.css`, `web/pages/AgentPage.tsx`, `web/components/charts.tsx`, `web/lib/exitReport.ts`, `capabilities/manifests/*.json`, `plugins/longtail-research/.claude-plugin/plugin.json`, `adapters/codex/config.toml.example`, `adapters/grok-build/config.toml.example`, `docs/MCP_APPS.md`.

## Appendix D — PAYG evidence paths

`apps/rental-mcp/src/{main.ts,server.ts,provider-client.ts,reservations.ts}`, `apps/rental-server/src/{provider-instance.ts,service.ts,app.ts}`, `apps/composite-provider/src/{instance.ts,protocol.ts,orchestrator.ts}`, `apps/e2e/src/{topology.ts,storyline.ts}`, `docs/demo/d2-run-*.json`. The probe drove the topology from `apps/e2e/src/topology.ts` with the customer MCP in `PAYG_PAYMENT_MODE=mock`. Raw probe output was kept outside the repo and contains no secrets.
