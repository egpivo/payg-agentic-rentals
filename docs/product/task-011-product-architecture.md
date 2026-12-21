# Task 011 — PAYG Product Architecture (proposal)

Status: **design proposal, not implemented**. All payments today are **MOCK**. Gate E1 is **not authorized**. Findings referenced as "Gap n" are in [task-011-product-audit.md](task-011-product-audit.md). Sequencing is in [task-011-implementation-roadmap.md](task-011-implementation-roadmap.md).

## 1. Positioning

> **PAYG — The Commerce Layer for AI Agents.**
> Any agent. Any provider. One rental and payment protocol.

- The **AI conversation is the product surface**. A user asks ChatGPT, Claude or Codex to rent something, and the agent discovers, quotes, pays, operates and releases it through PAYG's MCP.
- The **website is the visual record and management surface** of what agents did: the rental tree, money flow, evidence, policy. It is not a catalogue to browse and book.
- **Not** a consumer booking marketplace: no listings-first UX, no cart, no checkout page.
- Honesty rule (owner): never present simulated as live. Every surface carries **MOCK / TESTNET / MAINNET**.

## 2. Architecture diagrams (Task E)

### 2.1 Agent path

```mermaid
flowchart TD
  subgraph AI["AI interfaces"]
    CGPT[ChatGPT]
    CL[Claude / Claude Code]
    CX[Codex]
    OT[Other MCP agents]
  end
  subgraph INT["MCP / agent integration"]
    STDIO["rental-mcp (stdio, exists)"]
    HTTP["Remote MCP: Streamable HTTP + OAuth (Phase 2, new)"]
  end
  subgraph RT["PAYG API / runtime"]
    CUST["Customer runtime: reservations, journal, policy, GuardedSigner"]
  end
  subgraph ENG["Rental & composition engine"]
    CA["Composite A"]
    CB["Composite B"]
  end
  subgraph PAY["Payment / settlement engine"]
    FAC["Facilitator (MOCK today)"]
  end
  subgraph NET["Provider network"]
    P1[Primitive provider 1]
    P2[Primitive provider 2]
    P3[Primitive provider 3]
  end
  CL --> STDIO
  CX --> STDIO
  OT --> STDIO
  CGPT --> HTTP
  CL -.-> HTTP
  STDIO --> CUST
  HTTP --> CUST
  CUST --> CA
  CA --> CB
  CA --> P1
  CB --> P2
  CB --> P3
  CUST --> FAC
  CA --> FAC
  CB --> FAC
```

### 2.2 Dashboard path

```mermaid
flowchart LR
  DASH["Web dashboard (read-only MVP)"] --> API["Owner-scoped read API (new)"]
  API --> J["Customer journal + rental records"]
  API --> ORCH["Composite orchestration DB (read-only)"]
  API --> PROV["Provider HTTP: /resources, /manifest"]
  API --> LED["Settlement ledger (/_mock/evidence in MOCK)"]
  DASH -.->|"Phase 3: authorized management, human approval"| APPR["Approval endpoint"]
```

### 2.3 ASCII fallback

```
AI interfaces (ChatGPT | Claude | Codex | other agents)
        |                 stdio (today)  /  Streamable HTTP + OAuth (Phase 2)
        v
MCP / agent integration  (rental-mcp: 7 tools today + read tools)
        |
        v
PAYG API / runtime  (customer: reservations, journal, policy -> GuardedSigner)
        |
        v
Rental & composition engine  (Composite A -> Composite B -> primitives)
        |
        v
Payment / settlement engine  (facilitator: MOCK today; TESTNET only after Gate E1)
        |
        v
Provider network  (3 local primitive providers; no external provider yet)

Dashboard --> owner-scoped READ API --> journal | orchestration DB | manifests | ledger
          (no write path in the MVP; never declares payment/release complete)
```

## 3. C1 — MCP tool groups

Rule: map to **existing** tools first. Add only read tools that wrap records that already exist.

| Group | Existing tool(s) | Change proposed | New tool |
|---|---|---|---|
| discover | `list_resources`, `get_resource` | Keep `quoteId`, `manifestHash`, `expiresAt`; show human amounts (`0.20 USDC`) next to base units | — |
| quote / availability | `get_resource` (availability, pricing) | Return the fresh quote and valid durations in refusal `details` (Gap 6) | — (no separate `get_quote`) |
| reserve / activate | `reserve_resource`, `activate_rental` | Surface `POLICY_MISSING` and violations (Gap 5) | — |
| operate | `operate_device` | List valid operations on `UNSUPPORTED_OPERATION` | — |
| status | `get_rental` | Add `mode`; fix evidence labeling (Gap 1) | `list_rentals` (Gap 4) |
| recover | implicit (startup recovery, `PAYMENT_PENDING` retry) | Report the recovery outcome as status in `list_rentals` | — |
| release | `release_rental` | Clear error for HELD; `cancel_rental` later (Gap 8) | `cancel_rental` (Phase 2) |
| evidence | — | — | `get_payment_evidence` (journal history + ledger entry, mode-labelled), `get_composition` (component tree, sub-payments, obligations) |
| context | — | — | `get_policy` (limits and remaining); optional `whoami` folded into it |

Net new: **`list_rentals`, `get_composition`, `get_payment_evidence`, `get_policy`** (all read-only), plus `cancel_rental` later. No duplicates of existing tools.

Conventions for all tools:
- **Effects:** clause in every description (LongTail convention), e.g. "Effects: signs and submits one payment (MOCK settlement in mock mode); writes the local journal."
- **`outputSchema`** on every tool, matching the existing `{ok,data|code}` envelope.
- **Mode marker** on every result: `mode: "mock" | "testnet" | "mainnet"`. In mock mode the evidence fields read `evidenceSource:"mock"`, carry no explorer URL, and use no chain-looking round.
- **Server instructions**: the lifecycle order, units, the meaning of `PAYMENT_PENDING`, composition paths, and the current mode.

## 4. C2 — Web dashboard information architecture

| Page | Purpose | Data source (existing) |
|---|---|---|
| Overview | Mode banner, active rentals, recent payments, policy headroom | journal, rental records |
| Rentals | List; detail = **rental tree** (A → B → primitives), state per node, timeline | orchestration DB (logic in `apps/e2e/src/storyline.ts:141-260`), provider manifests |
| Transactions & evidence | Payment state history, settlements per level, `signedTxnSha256`, SHA-linked chain | journal (`cli/journal-inspect.ts`), ledger, `docs/demo/d2-run-*.json` |
| Providers | Catalog and manifests, resale flags | `GET /resources`, `GET /resources/:id/manifest` |
| Policy & agents | Spending limits, agent identity, connected clients | `policy.json` (read), `agentRef` |

**Smallest useful MVP:** a read-only, local-first page with **Rental tree + Transactions/evidence viewer**. A fixed, non-dismissable **MOCK — simulated payments, no chain transaction** banner. No write actions. It can start from static D2 transcripts, then move to the read API.

## 5. C3 — Provider SDK and onboarding

| Capability | Today | Proposed (Phase 3) |
|---|---|---|
| Provider configuration | `provider-config` files; `launch-providers` starts local instances | Documented config schema + template repo |
| Protocol | `RentalProtocol` interface (reserve/activate/operate/release/cancel/renew HTTP) | Versioned conformance test kit |
| Manifest | Composite manifest + `manifestHash`; `resaleAllowed` flag | Signed manifests; resale terms surfaced to agents |
| Identity | Provider `payTo` address only | Provider identity registration + authorization |
| Onboarding | None external | Sandbox (MOCK) → conformance → TESTNET under an approved gate |

## 6. Task D — Interactive experience

Follow LongTail's MCP Apps pattern: a versioned `ui://payg/rental-v1.html` resource; `structuredContent` plus a **full text fallback** for non-App hosts; empty CSP (**no network inside the view**); bridge actions restricted to **read-only** tools (`get_rental`, `get_composition`, `get_payment_evidence`). Never `activate_rental`, never release.

Five interactions:
1. **Quote card**: price in human units, duration, hold expiry, composition preview; "Ask agent to reserve" sends a chat message and does not call a tool.
2. **Rental tree**: expandable A → B → primitives with per-node state.
3. **Payment receipt**: state history, amount, mode badge, ledger hash; an explorer link **only** for TESTNET/MAINNET.
4. **Operations panel**: valid operations per component; a selection is sent to chat for the agent to run.
5. **Release/obligations summary**: downstream releases, refunds due vs refunded.

Rules:
- The frontend **only renders authoritative backend state**. It never infers or declares a payment settled or a rental released.
- **MOCK / TESTNET / MAINNET** is labelled on every card, page, receipt and text fallback.
- Unknown values render as unknown (LongTail `--unknown`). They are never filled with defaults.

## 7. Cross-cutting design

**Authentication and agent identity.** Today: a persistent local `agentRef`, a renterKey per rental, and one provider bound per `PAYG_MCP_HOME`. Remote MCP (Phase 2) uses OAuth 2.1 with RFC 9728 protected-resource metadata, as LongTail does. Principal = OAuth `sub`. Scopes `payg.read` / `payg.rent` / `payg.pay` map fail-closed to the tools listed per principal.

**Authorization boundaries.** Read scopes never reach signing. `payg.pay` still passes the local policy and the GuardedSigner. The dashboard and widgets hold read access only in the MVP.

**Data ownership.** Provider DBs stay provider-owned and are read only through provider HTTP. The composite orchestration DB is owned by each composite operator. The customer journal and secrets are owned by the customer home, and `secrets.json` is never exposed to any UI.

**How the dashboard reads.** Through a new **owner-scoped read API**, never by opening DB files from the browser. `GET /rentals/:id` requires `X-Renter-Key` today, so the read API runs on the customer side, with the customer's own credentials, and returns redacted views.

**Reuse.** The existing stdio MCP server, error envelope, annotations, journal, `storyline.ts` tree queries, manifest endpoint and D2 transcripts.

**Genuinely necessary new endpoints.** (1) The owner-scoped read API: list rentals, rental tree, payment evidence, policy. (2) A remote MCP endpoint (Phase 2). (3) An approval endpoint (Phase 3, only with real payments). Nothing else.

**Real payments later without weakening invariants.** Gate E1 and later steps are **separate, explicitly authorized steps**. The GuardedSigner, policy, idempotency and reconciliation stay unchanged. Real mode adds a **host-independent human approval** step (LongTail D32 style: browser OIDC, single-use token) above a threshold. The mode is chosen by configuration and shown on every output, and no UI or agent can switch it.

## 8. Unresolved (see roadmap for the full owner list)

Hosting, auth provider, first AI client, whether MCP Apps views come in Phase 1 or 2, and the scope of the read API.
