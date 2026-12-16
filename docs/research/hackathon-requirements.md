# Hackathon Requirements — AlgoBharat Regional Hackathons

Status: research (Task 002). Checked 2026-12-16.

Legend: **[V]** verified on a source page · **[O]** owner-provided, not independently verified · **[U]** unknown

## Sources
- https://dapp.ing/hackathons/algobharat-regional-hackathons (HTTP 200, read in full; the page says "Updated Sep 5, 2026").
- https://dorahacks.io/hackathon/algobharat-regional-hack/detail returned **HTTP 405** to automated fetches, so its content is **not verified**. Check it manually before submitting.
- Not to be confused with the separate Algorand Global x402 Challenge.

## Verified details [V — dapp.ing]
| Item | Text on page |
|---|---|
| Organizer | "run by Algorand Foundation" |
| Dates | "runs March 20 to December 31, 2026" |
| Deadline | "Project submissions close on December 31, 2026" (**no time or timezone given**) |
| Format | "an online hackathon with no physical venue" |
| Track | "a single focused track: Agentic Payments (x402) … AI agents, applications, APIs and services transact autonomously using x402 micropayments on Algorand" |
| Mandatory tech | "x402 implementation is mandatory" |
| Judging | "innovation and creativity, technical merit, potential for impact, learning and collaboration, presentation and demo, and proof of transactions on TestNet or MainNet" (no weights) |
| Starter | "An x402 starter repository is published" (URL not given; probably `algorandfoundation/x402-demo` **[U]**) |

## DoraHacks page content [O — pasted by owner 2026-12-16, not fetched]
- Counters at the time: "Builds 93", "Hackers 280". Tabs: Details, Builds, Hackers, Tracks, Announcements, Ask Question.
- "AlgoBharat Regional Hackathon Sponsorship Program is designed to enable Web3 communities, colleges, developers and builders across India to host high-quality, inclusive hackathons with an Algorand-focused blockchain track."
- Priorities: "student and developer readiness, learning outcomes, and meaningful participation".
- **Implication [Q]:** this is a *sponsorship programme for community-hosted hackathons*, so the DoraHacks BUIDL may be submitted under a specific regional event or track. Confirm on the Tracks tab which track and event to submit to, and whether location or eligibility rules apply. The emphasis on learning outcomes supports keeping a clear audit trail and docs.

## Build page details [O — owner/GPT reading of the DoraHacks Build page, 2026-12-16; not independently fetched]
- Deadline shown as **2027-01-01 02:29 UTC+8 = 2026-12-31 18:29 UTC**. Trust the platform countdown.
- Tracks: Agentic Commerce (x402 & Agentic Payments) · Future of Finance (DeFi & Payments) · Open Innovation. **We submit to Agentic Commerce.**
- Rewards shown: "Global Builder Recognition" (+1 more); no cash amount seen.
- Competing builds named (from listing descriptions only; implementations not reviewed): API/agent marketplaces (AgentPay, AIHUB, Agent-Market, Algogent, modu, AlgoPe); spending-control (MandateGuard, Agent Spend Policy Engine, Sachet); **ComputeX (#48065), a pay-per-job GPU marketplace on Algorand x402, which overlaps a GPU demo**; TrustMesh (#48061), which claims atomic multi-payment groups; KRAVEN, Facet, VeriPass, Shadow.
- Implication: plain x402 payments, marketplaces and spending limits are crowded. The **rental lifecycle (exclusive hold → use → renew → release/expiry)** is the visible gap in the listing, though the listing was only partly reviewed.

## Unverified or missing [U]
- Submission timezone and exact cutoff. **Plan for Dec 30 local time.**
- The required submission artifacts (repo, video, deck, tx links). The page lists none; "demo" and "tx proof" appear only as judging criteria.
- Eligibility (the page mentions communities "across India"; restrictions are unknown), team size, and prizes.
- Anything only on DoraHacks (tracks, rules, BUIDL form fields).

## Mapping judging criteria → plan
| Criterion | What we show | Priority |
|---|---|---|
| Proof of transactions | TestNet USDC `axfer` txids from x402 settlement, linked from the README and from `get_rental` evidence; explorer links | P0 |
| Technical merit | Reservation-first lifecycle; replay/duplicate protection; reconciliation of unknown outcomes; invariant tests | P0/P1 |
| Presentation & demo | A Claude Code/Codex agent rents a GPU through MCP; a second agent is rejected with 409 and is **not charged** | P0 |
| Innovation | PAYG rental semantics (exclusivity, expiry, renewal) for agents, not another pay-per-API-call gateway | P1 |
| Potential impact | The same protocol covers the five PAYG rental models (space, equipment, digital, subscription, bundle) | narrative |
| Learning & collaboration | Public audit trail: `docs/research`, ADRs, `logs/development` | free |
