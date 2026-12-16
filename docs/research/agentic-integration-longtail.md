# Agentic Integration — LongTail

Status: research (Task 002). Read-only inspection.
Repo: `egpivo/longtail-exit-radar` (**private**) @ `dc8f5e5210185b800aba43879023ac115eacae582e4971ec6f055d5d3b76485d` (SHA-256 object format; 2026-12-15, "Selection context … (#32)"), shallow-cloned into scratch.

Legend: **[V]** verified · **[I]** inferred · **[P]** proposed

## 1. Nature of the project [V `README.md`]
A Solana long-tail token research agent (Cloudflare Worker). It "never signs or sends transactions", so **it has no payment code**. Its value for us is the agent harness: remote MCP, Auth0, capability manifests, human approval, idempotency, and evidence refs.

## 2. Inventory [V]
| Area | Path | Key symbols |
|---|---|---|
| Auth0 verifier | `src/mcp/auth0.ts` | RS256 against the issuer JWKS; optional `azp` allowlist (`AUTH0_ALLOWED_CLIENT_IDS`); identity = `sub`; capabilities from RBAC `permissions` or `scope`, filtered by prefix `longtail.` |
| Capabilities | `src/mcp/capability.ts` | `CAPABILITIES = ["longtail.read","longtail.routing_probe"]`, `requiredCapability(tool)`, `allowedTools(caps)`, `assertAllowed`, `interface Principal` |
| Remote transport | `src/mcp/remote.ts`, `src/mcp/http.ts`, `wrangler.jsonc` | `remoteToolCall(req, verifier, provider)`; Durable Objects `MCP_STATE`, `RESEARCH_LIMITER` |
| Tool contracts | `src/mcp/provider.ts` | `TOOL_SCHEMAS` (zod), `TOOL_ANNOTATIONS` (`readOnlyHint/destructiveHint/idempotentHint/openWorldHint`), `ToolResult {ok, runId, duplicateOf, evidence}` / `{ok:false, code, retryAfterSec}`, `toolsFor(principal)` |
| Idempotency | `src/mcp/provider.ts` (around line 548) | `idempotencyKey` `^[A-Za-z0-9_-]{8,64}$`: same key and same args return the existing run as `duplicateOf`; a dedupe window applies |
| Human approval | `src/harness/approval.ts`, `humanApproval.ts`, `capabilities/manifests/harness.request_approval.json` | `ApprovalManager`; `APPROVAL_TTL_MS = 10 min`, `TOKEN_TTL_MS = 5 min`, `MAX_PENDING_PER_PRINCIPAL = 5`; "The agent cannot approve"; approval via a browser URL; exact args are bound |
| Evidence | `src/harness/evidence.ts` | `EvidenceRefSchema` (`longtail.evidence/v1`): `journalRunId, receiptCallId, duplicateOf, argsHash, workflowId, harnessRunId, toolCallId, requestId (approval), recordedAt`; `verifyEvidenceRef` |
| Capability registry ("Cordis") | `src/cordis/{manifest,registry,resolver}.ts`, `capabilities/manifest.schema.json`, `capabilities/manifests/*.json` | `cordis.capability/v1` manifests with `supports.intents/facts` and `interface.kind = mcp_tool`; `validateRegistry` |
| Limits | `src/mcp/limits.ts` | `ResourceLimiter`, `DEFAULT_LIMITS`, `LimitError` |
| Plugin + skill | `plugins/longtail-research/{.claude-plugin/plugin.json,.mcp.json,skills/…/SKILL.md}`, `.claude-plugin/marketplace.json` | Claude Code plugin packaging |

## 3. Reuse classification
| Component | Class | Rental use |
|---|---|---|
| `TOOL_ANNOTATIONS` + `ToolResult` envelope + error codes | **Reuse pattern** | Same envelope for rental tools |
| `idempotencyKey` → `duplicateOf` | **Reuse pattern** | `reserve_resource` and `activate_rental` |
| `ApprovalManager` (exact-args binding, TTLs, agent cannot approve) | **Adapt** (P1) | Gate `activate_rental` when the amount exceeds an auto-approve threshold |
| `EvidenceRefSchema` | **Adapt** | Becomes `RentalEvidence` with `reservationId, paymentTxId, network, asset, amount, payer, payTo, activatedAt, exclusiveUntil, registryRecord?` |
| `auth0.ts` + `capability.ts` + `remote.ts` | **Reuse pattern** (P1/Phase 4) | For a remote provider MCP. **No new IdP is needed**: ProofMeter's remote MCP also uses Auth0 (`apps/cloud-backend/src/remote-mcp/auth.ts`) |
| Cordis manifests | **Optional** | Nice for discovery, but not needed for the demo |
| Solana/research code | Not relevant | |

## 4. Constraint
Because the repo is **private**, judges cannot build against it. Anything we use must be **copied into this repo** with attribution in the commit message (same owner). We cannot depend on it at runtime.
