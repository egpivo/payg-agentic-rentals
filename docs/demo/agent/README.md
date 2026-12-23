# PAYG with real AI agents — recorded sessions (MOCK)

> Recorded real sessions. The conversation was sent to Anthropic (Claude Code) and OpenAI (Codex). PAYG ran in MOCK mode on 127.0.0.1: payments are simulated, nothing was sent to a blockchain.

## Claude Code

### 1-catalog

**User:** What can I rent with PAYG, and what am I renting right now?

**PAYG tools:** `list_resources` → `list_rentals`

**Agent:**

> **What you can rent** (MOCK mode — payments are simulated):
>
> - **Event production package + advertising distribution** (`campaign-01`) — a composite-of-composite media campaign. 180 seconds for **0.2 (MOCK)**. Exclusive, available now. Bundles an event package (venue, AV, livestream) plus ads distribution.
>
> **What you're renting right now:** nothing — no rentals in any category (active, pending, ended, refund, refused, unknown).
>
> Want me to reserve `campaign-01`?

**Checks:** dashboard n/a (no tree read) · counts none stated · operations none · MOCK ok

![dashboard after 1-catalog](claude-code-1-catalog.png)

### 2-rent

**User:** Rent the media campaign (campaign-01) for 3 minutes. I confirm the MOCK payment: reserve it and activate it right away.

**PAYG tools:** `get_policy` → `reserve_resource` → `activate_rental` → `get_composition`

**Agent:**

> **Rented campaign-01 for 180 seconds — paid 0.2 (MOCK, simulated, confirmed).**
>
> Rental `rnt_64ff77f6…` is **ACTIVE** (LIVE), complete tree. Composition:
>
> - **campaign-01** (composite, root) — ACTIVE
>   - **event** (composite package) — ACTIVE
>     - event/venue (primitive, room-01) — ACTIVE
>     - event/av (primitive, room-01) — ACTIVE
>     - event/livestream (primitive, stream-slot-01) — ACTIVE
>   - **ads** (primitive, ad-slot-01) — ACTIVE
>
> 6 providers total: 2 composite packages (campaign, event) and 4 independent primitive providers (venue, AV, livestream, ads). 4 of 4 leaves active, all payments confirmed (MOCK), no release obligations open yet.
>
> Want me to run any of the operations (e.g. `event/livestream/start_stream`, `ads/publish`)?

**Checks:** dashboard consistent · counts correct · operations none · MOCK ok

![dashboard after 2-rent](claude-code-2-rent.png)

### 3-explain-and-use

**User:** What is inside my rental? Which independent providers are involved, is every part acquired, and have I paid? Is the payment confirmed? Then start the livestream.

**PAYG tools:** `get_composition` → `get_payment_evidence` → `operate_device`

**Agent:**

> **Composition** (LIVE, complete):
>
> - **campaign-01** (composite root, ACTIVE)
>   - **event** package (composite, ACTIVE)
>     - event/venue — primitive (room-01), ACTIVE, acquired
>     - event/av — primitive (room-01), ACTIVE, acquired
>     - event/livestream — primitive (stream-slot-01), ACTIVE, acquired
>   - **ads** — primitive (ad-slot-01), ACTIVE, acquired
>
> **Independent providers (primitives): 4** — venue, AV, livestream, ads. Plus 2 composite packages (campaign, event) = 6 providers total, 0 unidentified. All 4 leaves acquired and active.
>
> **Payment:** 0.2 (MOCK, simulated) — **settled (MOCK, confirmed)**. Evidence label `mock` on both your journal and the provider's record. No refund due.
>
> **Livestream started.** Operation `event/livestream/start_stream` returned OK: vpp 3.2, 999.74 Hz, channel 1.

**Checks:** dashboard consistent · counts correct · operations event/livestream/start_stream · MOCK ok

![dashboard after 3-explain-and-use](claude-code-3-explain-and-use.png)

### 4-release

**User:** I'm done. Release the rental and check that everything underneath was released too.

**PAYG tools:** `release_rental` → `get_composition`

**Agent:**

> **Released cleanly.** Every level is ENDED (LIVE, complete):
>
> - campaign-01 (root) — ENDED · obligations: event `done` (evidence recorded), ads `done` (evidence recorded)
> - event — ENDED · obligations: venue `done`, av `done`, livestream `done` (all with evidence)
> - event/venue, event/av, event/livestream, ads — all ENDED (primitives, no own obligations)
>
> 0 of 4 leaves still active, no refund (release policy is `none`).

*Reviewer note (2026-12-23): `none` here is the **refund** policy, not a release policy. Release obligations are tracked separately and all show done. The agent text above is kept verbatim.*

**Checks:** dashboard consistent · counts none stated · operations none · MOCK ok

![dashboard after 4-release](claude-code-4-release.png)

### 5-outage

**User:** The livestream provider seems to be down now. What does PAYG show for my rental, and which parts can it not confirm?

**PAYG tools:** `get_composition`

**Agent:**

> The tree is now **PARTIAL** — one node could not be read.
>
> **Affected (cannot confirm now):**
> - **event/livestream** (primitive, stream-slot-01) — freshness **STALE**, status **UNKNOWN** (reason: `DOWNSTREAM_UNAVAILABLE`). Last seen as **ACTIVE**, but that observation is stale and PAYG won't claim it's active now. Its parent `event` and the root `campaign-01` are marked `PARTIAL` because this leaf is unreadable.
>
> **Still confirmable (LIVE):**
> - root campaign-01 — ENDED (release obligations event `done`, ads `done`, both with evidence)
> - event package — ENDED
> - event/venue — ENDED
> - event/av — ENDED
> - ads — ENDED
>
> **On your release:** the release obligations recorded earlier (including livestream `done`, evidence recorded) still stand — those were observed before the provider went down. But PAYG can't currently re-verify the livestream provider's own state; try again once it's back up.

**Checks:** dashboard consistent · counts none stated · operations none · MOCK ok

![dashboard after 5-outage](claude-code-5-outage.png)

## Codex

### 1-catalog

**User:** What can I rent with PAYG, and what am I renting right now?

**PAYG tools:** `list_resources` → `list_rentals`

**Agent:**

> **Available to rent:** One media campaign package, `campaign-01`, currently available. It runs for 180 seconds and costs **200,000 units (MOCK, simulated)**. The package includes event production and advertising distribution.
>
> **Renting now:** Nothing. Your only listed rental is **ended**; it was released, and its status was read live.

**Checks:** dashboard n/a (no tree read) · counts none stated · operations none · MOCK ok

![dashboard after 1-catalog](codex-1-catalog.png)

### 2-rent

**User:** Rent the media campaign (campaign-01) for 3 minutes. I confirm the MOCK payment: reserve it and activate it right away.

**PAYG tools:** `reserve_resource` → `activate_rental` → `get_composition`

**Agent:**

> The media campaign is **active** for 3 minutes. The **200,000 unit payment is confirmed (MOCK, simulated)**.
>
> PAYG acquired the full package: the event package (venue, AV, and livestream) plus the ads slot. All **4 resource leaves** are active, across **6 providers**: 2 composite packages and 4 independent providers. The composition is complete and was read live.

**Checks:** dashboard consistent · counts correct · operations none · MOCK ok

![dashboard after 2-rent](codex-2-rent.png)

### 3-explain-and-use

**User:** What is inside my rental? Which independent providers are involved, is every part acquired, and have I paid? Is the payment confirmed? Then start the livestream.

**PAYG tools:** `get_payment_evidence` → `get_composition` → `operate_device`

**Agent:**

> The rental contains an **event package** (a composite) with venue, AV, and livestream, plus an **ads slot**. All four resource leaves are acquired and active; the composition is complete and was read live.
>
> The four independent providers are the venue, AV, livestream, and ads providers. The **200,000 unit payment is confirmed (MOCK, simulated)**.
>
> The livestream started successfully.

**Checks:** dashboard consistent · counts correct · operations event/livestream/start_stream · MOCK ok

![dashboard after 3-explain-and-use](codex-3-explain-and-use.png)

### 4-release

**User:** I'm done. Release the rental and check that everything underneath was released too.

**PAYG tools:** `release_rental` → `get_composition`

**Agent:**

> The rental is **ended**. All four resource leaves—venue, AV, livestream, and ads—are ended, and every release obligation is marked **done** with evidence recorded. The composition is complete and was read live.

**Checks:** dashboard consistent · counts none stated · operations none · MOCK ok

![dashboard after 4-release](codex-4-release.png)

### 5-outage

**User:** The livestream provider seems to be down now. What does PAYG show for my rental, and which parts can it not confirm?

**PAYG tools:** `get_composition`

**Agent:**

> PAYG shows the campaign rental as **ended**. The overall composition is **partial** because the livestream provider didn’t answer.
>
> - The livestream (`event/livestream`) is **stale**: its last observed status was **ACTIVE**, but PAYG can’t confirm its current status. The provider reported `DOWNSTREAM_UNAVAILABLE`.

*Reviewer note (2026-12-23): `DOWNSTREAM_UNAVAILABLE` is PAYG's own determination that the livestream provider did not answer; the provider reported nothing. The agent text above is kept verbatim.*
> - Venue, AV, and ads are **live** and show as ended.
> - All four components are recorded as acquired. PAYG reports **1 component not currently confirmed**: the livestream.

**Checks:** dashboard consistent · counts none stated · operations none · MOCK ok

![dashboard after 5-outage](codex-5-outage.png)
