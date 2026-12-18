# Product & Architecture Decisions — Consolidated (Tasks 001–003)

Status key: **Accepted** (owner direction given) · **Proposed** (awaiting approval) · **Superseded**.
Task 003.1: the owner approved the overall architecture and narrative; items below marked Accepted reflect that. Earlier records stay in `architecture-decisions.md` (Task 001) and `agentic-integration-decisions.md` (Task 002).

| ID | Decision | Status | Source |
|---|---|---|---|
| P1 | Reservation-first lifecycle; losers are refused before payment | **Accepted** (Task 003.1 approval) | ADR-001 |
| P2 | Settle before granting, order verify → pre-settlement validation → settle → activation → reconciliation (`system-architecture.md` §4); never grant in a handler that runs before settlement; mechanism: **manual facilitator settlement is primary** (P25) | **Accepted** | ADR-002; P25 |
| P3 | Provider DB is authoritative for rental state; no on-chain RentalRegistry in the MVP; payment evidence on-chain, rental state provider-attested | **Accepted** (owner: on-chain enforcement = P2) | ADR-003, owner Task 002 context |
| P4 | Bind payment ↔ rental with the rentalId in the x402 resource path, `UNIQUE(txId)`, declared payer = `axfer.sender` | Proposed | ADR-004, agent-payment-flow §6 |
| P5 | TestNet, USDC ASA 10458941, `@x402/*@2.34.0` pinned, GoPlausible hosted facilitator selected. A self-hosted facilitator is an untested option, not a verified fallback | **Accepted** (Phase 0) | ADR-005/007; P26 |
| P6 | Port `computeExpiry`; renewal extends; strict `<` for access validity; no duration 0 for exclusive resources | Proposed | ADR-006, domain model §1–2 |
| P7 | MCP on the agent side; provider is HTTP + x402; the provider never holds payer keys | **Accepted** (Task 003.1) | ADR-A1 |
| P8 | **Eight MCP tools**: list_resources, get_resource, reserve_resource, activate_rental, get_rental, renew_rental, release_rental, `operate_device` `{rentalId, operation}` | **Accepted** (Task 003.1) | Task 003 §5 |
| P9 | Spending authorization is agent-side (caps, allowlist, fuse); the hard cap is the funded session account; ProofMeter PolicyVault is not reused. Demo limits: perTxCap 0.05, sessionCap 0.20, autoApproveLimit 0.05 USDC | **Accepted** (owner, Phase 0) | ADR-A2 |
| P10 | No new identity provider; local stdio MCP has no auth; Auth0 only if remote MCP is added | Proposed | ADR-A3 |
| P11 | Autonomous within budget by default; approval only above a threshold | **Accepted** (Task 003.1); owner sets the values | ADR-A5 |
| P12 | Copy code from ProofMeter/LongTail with provenance; no runtime dependency (LongTail is private) | Proposed | ADR-A6 |
| P13 | Order: prove an x402 TestNet payment first, then domain/server, then MCP, then demo | **Accepted; in progress** (Phase 0 done; Phase 1 = domain/server) | ADR-A7 |
| P14 | Demo = simulated exclusive test equipment (`dev-scope-01`); no GPU marketplace, no meeting room | **Accepted** (Task 003 brief, reconfirmed 003.1) | ADR-A8 |
| P15 | Device enforces access by **live introspection** on every operation; tokens are opaque and stored hashed | Accepted with architecture (Task 003.1) | domain model §4 |
| P16 | One record per rental from HELD to ENDED (`rentalId` is also the reservation id); renewal is a separate quoted entity | Proposed | domain model §3 |
| P17 | Early release: immediately revokes access, no refund, disclosed in `get_resource` (`refundPolicy`) and in the `release_rental` output | **Accepted** (Task 003 brief, reconfirmed 003.1) | |
| P18 | Late or orphaned payments → `refund_due`, refunded manually on TestNet with the refund txid recorded | Proposed | lifecycle doc |
| P19 | Competitor claims stay at the description level until inspected; never named in negative comparisons | **Accepted** | positioning doc |
| P20 | Secrets: per-rental `renterKey` (control plane, incl. `get_rental`) and `accessToken` (device only); raw values never in LLM context or logs; local `0600` secrets file separate from the journal; recovery on restart via renterKey; tokens deleted after release/expiry | **Accepted** (Task 003.1) | system-architecture §3 |
| P21 | Renewal idempotency: one renewalId ↔ ≤ 1 txid; unknown outcome never re-signs; retries reconcile the original txid first | **Accepted** (Task 003.1) | interaction §2.2 |
| P22 | Evidence: payments on-chain, rental state provider-attested; no claim of trustless on-chain rental verification | **Accepted** (Task 003.1) | system-architecture §5 |
| P23 | Narrative uses only verified chain claims (no-fork finality once confirmed, ~3 s blocks); fee sponsorship is verified on GoPlausible **TestNet only** (not universal, not MainNet); latency is quoted as two observed samples, not a benchmark | **Accepted** (Task 003.1, updated Phase 0) | narrative; phase0-results |
| P24 | Task 003.2 clarifications: release is idempotent (repeat returns the stored ENDED result, no side effects); a lost accessToken cannot be reissued in the MVP (known limitation, surfaced as `NO_ACCESS_TOKEN`); the `0600` secrets file is permission-restricted, not encrypted; re-signing only after `lastValid` has passed **and** chain absence is confirmed | **Accepted** (Task 003.2) | system-architecture §3–4, interaction §1–2 |
| P25 | **Manual facilitator settlement is the primary payment mechanism** for activation and renewal; middleware upfront + `onBeforeSettle` is a reference implementation only. Phase 1 requirements: atomic txid claim before settle, no double settle under concurrency, unknown stays SETTLING, full x402 headers, never re-sign unresolved payments, traces separate from on-chain evidence | **Accepted** (Phase 0, 2026-12-17) | `docs/research/phase0-results.md` |
| P26 | GoPlausible facilitator on TestNet; fee sponsorship **verified on-chain** (fee payer `ZMFK2OI7…RA22AA`, agent `axfer` fee 0) | **Accepted** (Phase 0) | phase0-results §1 |
| P27 | Agent-side payment foundation: strict payment intent bound to reservation + quote; deny-by-default spending policy (per-tx/session/UTC-day, allow-lists, BigInt); HMAC authorization verified by an independent `GuardedSigner`; signed bytes persisted before submission; uncertain outcomes recovered by txId and **never re-signed**. 005.3.1: a durable cross-process signingClaim is taken with the authorization in one locked update (the linearization point); a claim is never taken over automatically, and an orphaned claim needs explicit owner resolution (SIGNING_ABANDONED). Authorizations are bound to frozen policy snapshots, last 60 s, and are void if the signer's pre-sign policy re-read differs. Existing payments are matched before expiry is checked. 005.3.2: backend outcomes are classified. Only a contractual `DefinitiveSigningFailure` releases the claim; any other throw, timeout, lost response or malformed result keeps it as `outcome_unknown`, which requires owner resolution and is never retried. 005.3.3: owner resolution is decided inside the journal lock. It is refused while a same-host holder PID is alive; a cross-host claim needs external remote-stop evidence; confirmation, an evidence reference and a disposition (abandon / reauthorize, where reauthorize requires a fresh authorization) are mandatory; concurrent resolvers serialize. 005.3.4: resolution is gated by verified evidence. `reauthorize` requires an unexpired intent and SignerAudit = no_signature (chain absence never suffices); a replacement after an unresolved signing requires `void_expired`, meaning the validity window has closed (`intent.expiresAt` + 120 s, with backend contract `lastValid ≤ intent.expiresAt`) and ChainEvidence = absent_final, and it needs a new paymentId chosen by the owner; `abandon` remains the conservative option; signed, submitted and unknown payments are never resolved, only recovered; every resolution is appended to `claimResolutions`. P24 re-signing and replacement payments are not implemented and need a separate owner decision. Production signer and payment MCP tool not yet approved | **Proposed** (Task 005.3) | payment-authorization.md |
| — | Middleware-first mechanism ("upfront flow or after-settle hook", P2 / Task 001 ADR-002 / Phase 0 preferred) | **Superseded** by P25 | |
| — | Task 001 "GPU equipment" MVP | **Superseded** by P14 | |
| — | Task 002 "5 tools" | **Superseded** by P8 | |

## Open questions and blockers (owner)
1. ~~P8~~ resolved: `operate_device` is the 8th tool (Task 003.1).
2. ~~Funds/accounts~~ resolved (Phase 0): three TestNet accounts generated locally, opted in to USDC, agent A funded from the Circle faucet.
3. ~~Facilitator~~ resolved: GoPlausible hosted; fee sponsorship verified on TestNet (P26).
4. ~~Policy values~~ resolved (owner): perTxCap 0.05, sessionCap 0.20, autoApproveLimit 0.05 USDC.
5. ~~Agent B runtime~~ resolved (owner): second Claude Code profile with independent credentials, journal and session state.
6. **Submission:** confirm the track (Agentic Commerce) and the regional event on DoraHacks; deadline 2026-12-31 18:29 UTC per the platform.
7. ~~Technical blocker~~ resolved (Phase 0): manual facilitator settlement (P25).
