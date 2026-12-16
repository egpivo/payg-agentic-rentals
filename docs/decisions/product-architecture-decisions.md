# Product & Architecture Decisions — Consolidated (Tasks 001–003)

Status key: **Accepted** (owner direction given) · **Proposed** (awaiting approval) · **Superseded**.
Task 003.1: the owner approved the overall architecture and narrative; items below marked Accepted reflect that. Earlier records stay in `architecture-decisions.md` (Task 001) and `agentic-integration-decisions.md` (Task 002).

| ID | Decision | Status | Source |
|---|---|---|---|
| P1 | Reservation-first lifecycle; losers are refused before payment | **Accepted** (Task 003.1 approval) | ADR-001 |
| P2 | Settle before granting, order verify → pre-settlement validation → settle → activation → reconciliation (`system-architecture.md` §4); never grant in a handler that runs before settlement; manual facilitator settlement is the documented fallback | **Accepted** (order); mechanism *pending Phase 0*, not implementation-ready | ADR-002; `@x402/hono` ordering |
| P3 | Provider DB is authoritative for rental state; no on-chain RentalRegistry in the MVP; payment evidence on-chain, rental state provider-attested | **Accepted** (owner: on-chain enforcement = P2) | ADR-003, owner Task 002 context |
| P4 | Bind payment ↔ rental with the rentalId in the x402 resource path, `UNIQUE(txId)`, declared payer = `axfer.sender` | Proposed | ADR-004, agent-payment-flow §6 |
| P5 | TestNet, USDC ASA 10458941, `@x402/*@2.34.0` pinned, GoPlausible hosted facilitator (self-host as fallback) | Proposed | ADR-005/007 |
| P6 | Port `computeExpiry`; renewal extends; strict `<` for access validity; no duration 0 for exclusive resources | Proposed | ADR-006, domain model §1–2 |
| P7 | MCP on the agent side; provider is HTTP + x402; the provider never holds payer keys | **Accepted** (Task 003.1) | ADR-A1 |
| P8 | **Eight MCP tools**: list_resources, get_resource, reserve_resource, activate_rental, get_rental, renew_rental, release_rental, `operate_device` `{rentalId, operation}` | **Accepted** (Task 003.1) | Task 003 §5 |
| P9 | Spending authorization is agent-side (caps, allowlist, fuse); the hard cap is the funded session account; ProofMeter PolicyVault is not reused | Proposed | ADR-A2 |
| P10 | No new identity provider; local stdio MCP has no auth; Auth0 only if remote MCP is added | Proposed | ADR-A3 |
| P11 | Autonomous within budget by default; approval only above a threshold | **Accepted** (Task 003.1); owner sets the values | ADR-A5 |
| P12 | Copy code from ProofMeter/LongTail with provenance; no runtime dependency (LongTail is private) | Proposed | ADR-A6 |
| P13 | Order: prove an x402 TestNet payment first, then domain/server, then MCP, then demo | Proposed | ADR-A7 |
| P14 | Demo = simulated exclusive test equipment (`dev-scope-01`); no GPU marketplace, no meeting room | **Accepted** (Task 003 brief, reconfirmed 003.1) | ADR-A8 |
| P15 | Device enforces access by **live introspection** on every operation; tokens are opaque and stored hashed | Accepted with architecture (Task 003.1) | domain model §4 |
| P16 | One record per rental from HELD to ENDED (`rentalId` is also the reservation id); renewal is a separate quoted entity | Proposed | domain model §3 |
| P17 | Early release: immediately revokes access, no refund, disclosed in `get_resource` (`refundPolicy`) and in the `release_rental` output | **Accepted** (Task 003 brief, reconfirmed 003.1) | |
| P18 | Late or orphaned payments → `refund_due`, refunded manually on TestNet with the refund txid recorded | Proposed | lifecycle doc |
| P19 | Competitor claims stay at the description level until inspected; never named in negative comparisons | **Accepted** | positioning doc |
| P20 | Secrets: per-rental `renterKey` (control plane, incl. `get_rental`) and `accessToken` (device only); raw values never in LLM context or logs; local `0600` secrets file separate from the journal; recovery on restart via renterKey; tokens deleted after release/expiry | **Accepted** (Task 003.1) | system-architecture §3 |
| P21 | Renewal idempotency: one renewalId ↔ ≤ 1 txid; unknown outcome never re-signs; retries reconcile the original txid first | **Accepted** (Task 003.1) | interaction §2.2 |
| P22 | Evidence: payments on-chain, rental state provider-attested; no claim of trustless on-chain rental verification | **Accepted** (Task 003.1) | system-architecture §5 |
| P23 | Narrative uses only verified chain claims (no-fork finality once confirmed, ~3 s blocks); fee sponsorship and measured confirmation time are *pending validation* | **Accepted** (Task 003.1) | narrative |
| P24 | Task 003.2 clarifications: release is idempotent (repeat returns the stored ENDED result, no side effects); a lost accessToken cannot be reissued in the MVP (known limitation, surfaced as `NO_ACCESS_TOKEN`); the `0600` secrets file is permission-restricted, not encrypted; re-signing only after `lastValid` has passed **and** chain absence is confirmed | **Accepted** (Task 003.2) | system-architecture §3–4, interaction §1–2 |
| — | Task 001 "GPU equipment" MVP | **Superseded** by P14 | |
| — | Task 002 "5 tools" | **Superseded** by P8 | |

## Open questions and blockers (owner)
1. ~~P8~~ resolved: `operate_device` is the 8th tool (Task 003.1).
2. **Funds/accounts:** create and fund TestNet accounts locally: provider (opt in to USDC), agent A, agent B. Is there a USDC testnet faucet source? (owner)
3. **Facilitator:** is the hosted GoPlausible facilitator acceptable for the demo? Does it sponsor fees on TestNet? (verify in Phase 0)
4. **Policy values:** perTxCap, sessionCap, autoApproveLimit for the demo.
5. **Agent B runtime:** Codex or a second Claude Code profile?
6. **Submission:** confirm the track (Agentic Commerce) and the regional event on DoraHacks; deadline 2026-12-31 18:29 UTC per the platform.
7. **Technical blocker to verify first:** the per-route `upfront` flow or after-settle hook in `@x402/hono@2.34.0` (the source has `PAYMENT_FLOWS`; configuration is unverified). Fallback: manual facilitator settlement (verify → validate → settle → activate in our own handler), `system-architecture.md` §4. Must also confirm whether a hook can run pre-settlement validation between verify and settle.
