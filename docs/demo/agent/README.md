# PAYG with real AI agents — recorded sessions (MOCK)

> Recorded real sessions. The conversation was sent to Anthropic (Claude Code) and OpenAI (Codex). PAYG ran in MOCK mode on 127.0.0.1: payments are simulated, nothing was sent to a blockchain.

## Claude Code

### 1-catalog

**User:** What can I rent with PAYG, and what am I renting right now?

**PAYG tools:** `list_resources` → `list_rentals`

**Agent:**

> **What you can rent (MOCK, simulated)**
> 
> - **Event production package + advertising distribution** (`campaign-01`) — a composite-of-composite media campaign bundling an event package (venue, AV, livestream) plus an ads slot. 180 seconds for 200000 (0.2 units, MOCK). Available now.
> 
> **What you're renting right now**
> 
> Nothing. Your rentals list is empty across all states (no active, pending, ended, or refund items).
> 
> Want me to reserve `campaign-01` for you?

![dashboard after 1-catalog](claude-code-1-catalog.png)

### 2-rent

**User:** Rent the media campaign (campaign-01) for 3 minutes. I confirm the MOCK payment: reserve it and activate it right away.

**PAYG tools:** `reserve_resource` → `activate_rental` → `get_composition`

**Agent:**

> **Active — campaign-01** (MOCK, simulated)
> 
> - Rental ID: `rnt_bfa7b0d2…`
> - Paid: 0.2 (MOCK, confirmed). Status ACTIVE, read LIVE.
> - Hold until activation: used. Exclusive until ~3 min from activation.
> 
> **Composition (all ACQUIRED, ACTIVE, LIVE, payment confirmed):**
> - `event` (composite — event-package-01)
>   - `event/venue` — room-01
>   - `event/av` — room-01
>   - `event/livestream` — stream-slot-01
> - `ads` — ad-slot-01
> 
> No release obligations open yet. Ready to operate (e.g. `event/venue/unlock`, `event/livestream/start_stream`, `ads/publish`). Tell me what to run.

![dashboard after 2-rent](claude-code-2-rent.png)

### 3-explain-and-use

**User:** What is inside my rental? Which independent providers are involved, is every part acquired, and have I paid? Is the payment confirmed? Then start the livestream.

**PAYG tools:** `get_composition` → `get_payment_evidence` → `operate_device`

**Agent:**

> **Inside your rental** (composite-of-composite, all LIVE, all ACQUIRED, all paid confirmed MOCK)
> 
> Root: **campaign-01** (media campaign) — provider A
> - **event** → event-package-01 — provider B (composite)
>   - **event/venue** → room-01 — provider C
>   - **event/av** → room-01 (AV service) — provider D
>   - **event/livestream** → stream-slot-01 — provider E
> - **ads** → ad-slot-01 — provider F
> 
> Six independent providers in total (one per node above). Every declared component is ACQUIRED, every node is ACTIVE/LIVE, no release obligations open yet.
> 
> **Payment**: 0.2 (MOCK, simulated) — settled, label `mock`, provider evidence `mock` / `simulated_confirmed`. Confirmed. No real blockchain tx, no explorer link.
> 
> **Livestream started** ✓ — `event/livestream/start_stream` returned vpp 3.13, 1001.2 Hz, channel 1.

![dashboard after 3-explain-and-use](claude-code-3-explain-and-use.png)

### 4-release

**User:** I'm done. Release the rental and check that everything underneath was released too.

**PAYG tools:** `release_rental` → `get_composition`

**Agent:**

> Released. Every level reads ENDED (LIVE):
> 
> - **campaign-01** — ENDED. Release obligations: `event` done ✓ (evidence recorded), `ads` done ✓
> - **event** — ENDED. `venue` done ✓, `av` done ✓, `livestream` done ✓
> - **event/venue**, **event/av**, **event/livestream**, **ads** — all ENDED
> 
> No refund (policy is `none`). Nothing outstanding.

![dashboard after 4-release](claude-code-4-release.png)

### 5-outage

**User:** The livestream provider seems to be down now. What does PAYG show for my rental, and which parts can it not confirm?

**PAYG tools:** `get_composition`

**Agent:**

> The tree is incomplete (`PARTIAL`): the livestream provider did not answer (`DOWNSTREAM_UNAVAILABLE`).
> 
> **What PAYG shows now:**
> - **campaign-01** (root) — ENDED, read LIVE, but marked PARTIAL because something underneath could not be read
> - **event** — ENDED LIVE, also PARTIAL for the same reason
> - **event/venue** — ENDED, LIVE ✓
> - **event/av** — ENDED, LIVE ✓
> - **event/livestream** — **UNKNOWN**, freshness STALE. Last seen as ACTIVE (that reading is from before the outage); current state is not known. PAYG won't claim it's active or ended now.
> - **ads** — ENDED, LIVE ✓
> 
> **What cannot be confirmed:** the livestream component's current state. Everything under its provider (none here — it's a leaf) is affected. Release obligations stored before the outage still read `done` with evidence, so the release itself was already recorded; it's only the live state check that PAYG can't verify right now.
> 
> Payment: still confirmed (MOCK). No change there.

![dashboard after 5-outage](claude-code-5-outage.png)

## Codex

### 1-catalog

**User:** What can I rent with PAYG, and what am I renting right now?

**PAYG tools:** `list_rentals` → `list_resources`

**Agent:**

> **Available to rent:** Event production package + advertising distribution (`campaign-01`), available now for 3 minutes at **200,000 units (MOCK, simulated payment)**. It includes event production and advertising operations.
> 
> **Your rentals:** Nothing active right now. Your one listed rental has **ended**; it was released early.

![dashboard after 1-catalog](codex-1-catalog.png)

### 2-rent

**User:** Rent the media campaign (campaign-01) for 3 minutes. I confirm the MOCK payment: reserve it and activate it right away.

**PAYG tools:** `reserve_resource` → `get_policy` → `activate_rental` → `get_composition`

**Agent:**

> `campaign-01` is active for the 3-minute rental. The **200,000-unit payment is MOCK (simulated)**, and the provider status check found all four components active: venue, AV, livestream, and advertising.

![dashboard after 2-rent](codex-2-rent.png)

### 3-explain-and-use

**User:** What is inside my rental? Which independent providers are involved, is every part acquired, and have I paid? Is the payment confirmed? Then start the livestream.

**PAYG tools:** `get_payment_evidence` → `get_composition` → `operate_device` (UNSUPPORTED_OPERATION)

**Agent:**

> The rental contains two composites: an event package and an advertising slot. The event package includes a venue, AV, and livestream slot. **All four components are acquired and were live and active** when I checked.
> 
> The **200,000-unit payment is confirmed (MOCK, simulated)**. No real funds or blockchain transaction were involved.
> 
> I tried to start the livestream, but the device refused with `UNSUPPORTED_OPERATION`. The rental’s livestream component is acquired; the start command did not succeed.

![dashboard after 3-explain-and-use](codex-3-explain-and-use.png)

### 4-release

**User:** I'm done. Release the rental and check that everything underneath was released too.

**PAYG tools:** `release_rental` → `get_composition`

**Agent:**

> The rental is **ended**, and all four components are also **ended**: venue, AV, livestream, and advertising. Every release obligation is marked done, with evidence recorded; the tree is complete and live-checked.
> 
> There is no refund.

![dashboard after 4-release](codex-4-release.png)

### 5-outage

**User:** The livestream provider seems to be down now. What does PAYG show for my rental, and which parts can it not confirm?

**PAYG tools:** `get_composition`

**Agent:**

> PAYG shows the campaign rental as **ended** and its status check as **live**. The tree is **partial** because the livestream provider didn’t respond.
> 
> - **Livestream (`event/livestream`):** status is **unknown**; its last observed status was active. PAYG cannot confirm its current status or release state.
> - **Venue, AV, advertising, and the campaign/event package:** all show **ended** with live provider checks.
> - The livestream’s release obligation is marked done with evidence recorded, but its current provider state could not be checked.

![dashboard after 5-outage](codex-5-outage.png)
