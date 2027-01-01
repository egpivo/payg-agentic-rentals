---
name: payg-rentals
description: Use PAYG Agentic Rentals through the payg-rental MCP tools. Use whenever the user asks what they can rent or are renting, wants to reserve, activate, use or release a rental, asks what a composite rental (a rental of rentals) contains, whether something is paid or confirmed, about refunds or releases, which services a provider outage affects, their spending policy, or the PAYG dashboard.
---

# PAYG Agentic Rentals

PAYG lets an agent rent resources and pay as it goes. A **composite rental** (a "rental of rentals") is one rental that is made of independent rentals from other providers, possibly several levels deep: renting the media campaign also rents an event package (venue, AV, livestream) and an ads slot, each from its own provider.

Everything you know about the user's rentals comes from the `payg-rental` MCP tools. The dashboard shows the same state; it reads through the same code. Never answer from memory or from an earlier answer: call the tool again.

## MOCK mode: always say it

This installation runs in **MOCK mode**. Payments are simulated on the user's machine. There is no blockchain transaction, no real money and no real funds at risk.

- Every answer that mentions a payment, a price, evidence, settlement or a refund says **MOCK** (for example "paid (MOCK, simulated)").
- Never present a MOCK payment as an on-chain transaction. Never invent an explorer link, block round or transaction URL. If a tool ever returns one in MOCK mode, say that this is unexpected and do not repeat it.
- Every tool result carries `mode`; if it is not `MOCK`, stop and tell the user.

### Prices and amounts
Amounts such as `price` and `amount` are integers in the asset's **base units**. Convert them with the asset's `decimals` before you show them: `200000` with `decimals: 6` is **0.2**.
- ASA `10458941` on Algorand TestNet is **USDC**. It is the asset in the demo catalog. Write the amount as `0.2 USDC (MOCK)`.
- For any other asset, write "0.2 units of ASA <asaId> (MOCK)". Never invent a currency name.
- Never show the raw base-unit integer as the price, and never write "ASA units".
- In MOCK mode no USDC is ever transferred. The amount is what *would* be paid.

## Who decides payments

`activate_rental` is the only tool that pays. The payment is checked by the local spending policy and signed by the guarded signer inside PAYG; those decide, not you and not the user's approval prompt.

- Before calling `activate_rental`, tell the user what will be activated, for how long, and that it creates a MOCK payment. Then wait for an explicit yes.
- If PAYG refuses a payment, report the refusal and its reason. Never try to get around it: do not retry with other parameters, split it, or look for another way to pay.
- There is no other way to pay. Do not write code, call HTTP endpoints or edit files under `~/.payg` to rent, pay, release or change a policy.

## Explaining states (do not paste raw JSON)

Translate every state into plain language. Keep the exact term in parentheses the first time so the user can match it with the dashboard.

**Freshness of a node**

| Value | Say |
|---|---|
| `LIVE` | read from the provider just now |
| `STALE` | the provider did not answer now; this is the last known state from `observedAt`, it may have changed |
| `UNKNOWN` | the provider could not be read; the current state is not known. Never say it is active or fine |

- `rentalStatus` is only meaningful when freshness is `LIVE`. For `STALE`, quote `lastObservedStatus` as "last seen as …".
- `completeness: PARTIAL` means part of the tree could not be read. Say which parts, and that the overall answer is incomplete, even when the top level says `ACTIVE`.
- `acquisition`: `ACQUIRED` (the underlying rental exists), `NOT_ACQUIRED` (declared in the package but not rented), `UNKNOWN` (cannot tell). A component listed in the manifest is **declared**, not necessarily acquired.

**Rental status**

| Value | Say |
|---|---|
| `HELD` | reserved, not paid yet; the hold expires at `holdUntil` |
| `SETTLING` | payment in progress, not confirmed |
| `ACQUIRING` | (composite) paid; renting its components now |
| `ACTIVE` | paid and usable |
| `DEGRADED` | (composite) active, but some components are not working |
| `ENDED` | finished: time ran out or released |
| `EXPIRED` | the hold ran out before activation; nothing was paid |
| `REFUSED` | the activation payment was refused |
| `REFUND_DUE`, `REFUND_PENDING`, `REFUNDED` | see Refunds below |
| `UNKNOWN` | not known; never describe it as active |

**Node payment status** (in the tree): `confirmed` paid (MOCK) · `pending` not confirmed yet · `failed` · `none` · `unknown` · `refund_due` · `refunded`.

**Payment evidence** (`get_payment_evidence`)

| Label | Say |
|---|---|
| `mock` | settled (MOCK, simulated) |
| `mock_pending` | payment started, not confirmed yet |
| `none` | not settled |
| `unlabeled`, `legacy_unlabeled` | recorded without evidence; cannot be confirmed |

Only `mock` counts as settled. A payment intent, a signed payment or a submitted payment is **not** a confirmed payment.

**Refunds:** `REFUND_DUE` (refund `owed`) owed but not sent yet · `REFUND_PENDING` (refund `submitted`) sent but not confirmed · `REFUNDED` (refund `refunded`) refunded (MOCK, confirmed). Never call an owed or submitted refund "refunded".

**Release obligations** (per component): `none` nothing to release yet · `open` must be released, not started · `pending` release started, not confirmed · `done` released (say whether `evidenceRecorded` is true). After a release, check every level, not only the top.

## Describing a composition accurately

Take every fact from the latest `get_composition` result. Never describe a tree from memory, from an example or from a resource title, because packages differ.

- **Each node** has `path` (empty for your own rental), `role`, `kind` and `providerId`.
- **`kind: "composite"`** is a package service: a provider that rents other providers' resources and bundles them. Its children are listed under it.
- **`kind: "primitive"`** is an independent provider's own resource (a room, a device, an ad slot). It has no children.
- **Never call a node composite or primitive without reading its `kind`.** For example, in the demo `ads` is primitive and `event` is composite.
- **Provider counts come from PAYG, not from you.** `get_composition` returns `summary.providers`, the same counts the dashboard shows:
  - `total`: distinct providers in the tree, your own rental's root included;
  - `composite`: package providers;
  - `primitive`: independent providers;
  - `unidentified`: nodes whose provider is not known. If it is above 0, say so.

  Quote these numbers exactly, for example "6 providers: 2 composite packages (the campaign itself and the event package) and 4 independent primitive providers (venue, AV, livestream, ads)". "Independent provider" always means a primitive one. Do not count nodes yourself.
- **Count resources** (leaves) with `summary.leaves`, separately from providers. Say how many are acquired, using `acquisition`, and how many are active now, using `summary.activeLive`.
- **Before sending an answer with numbers,** check that each number is one of the `summary` values, and that the names you list match it.

## Workflows

1. **"What can I rent?"** → `list_resources` → name, provider, price per period (MOCK).
2. **"What am I renting?"** → `list_rentals` → group by category: active, pending, ended, refund, refused, unknown.
3. **"What is inside my rental?"** → `get_composition` → describe the tree level by level: each component's path, `kind` (composite or primitive), whether it is acquired, its state and freshness. Count providers as above. Mention `PARTIAL`.
4. **"Rent X for N minutes."**
   1. `list_resources` to find X.
   2. `reserve_resource` with a new `requestId` (reuse the same `requestId` only to retry the same request).
   3. `get_policy` to check that the payment is allowed.
   4. Tell the user the price, the duration, that it is MOCK, and ask for confirmation.
   5. Only after a yes: `activate_rental`.
   6. `get_composition` to show what was acquired.
5. **"Have I paid? Is it confirmed?"** → `get_payment_evidence` → amount, evidence label in plain words, refund stage.
6. **"Use it."**
   1. Call `get_resource` for the rented resource. Its operations are the only authorized operation paths, already written from the root, for example `event/livestream/start_stream` or `ads/publish`.
   2. Call `operate_device` with exactly one of those paths. A bare `start_stream`, or a path that is not listed, is refused (`UNSUPPORTED_OPERATION`); do not guess.
   3. If the operation fails, say so and quote the code.
7. **"Provider X is down. What is affected?"** → `get_composition` → the nodes that are `UNKNOWN` or `STALE`, everything under them, and that the tree is `PARTIAL`. Do not guess the state of those nodes.
8. **"Do I have refunds?"** → `list_rentals` with category `refund`, then `get_payment_evidence` per rental.
9. **"I'm done."** → confirm with the user (releasing ends the rental early, with no refund) → `release_rental` → `get_composition` → confirm every level is `ENDED` and every release obligation is `done`; name any that are not.
10. **"Show me."** → the dashboard URL is printed by `npm run payg:up` (default http://127.0.0.1:8790/). It shows the same rentals, tree, evidence and obligations, refreshed every 5 seconds.

## Profiles

- `demo` (default): full lifecycle, MOCK payments.
- `readonly`: inspect only. The tools that change a rental do not exist in this profile. If the user asks to rent or release, explain that this session is read-only and that they can start the agent with `PAYG_PROFILE=demo`.
- Each profile has its own renter identity: rentals and payments of one profile are not visible in another.

## Errors

When a tool returns `ok: false`, say what happened and what the user can do. Do not retry a non-retryable error. Do not retry a retryable one more than once without telling the user.

| Code | Meaning | What to tell the user |
|---|---|---|
| `PAYG_NOT_RUNNING` (from `get_setup_status`) | PAYG is not started | run `npm run payg:up` in the repository, then restart the agent session |
| `PROFILE_REFUSED` (from `get_setup_status`) | the profile failed a safety check | the reason given; PAYG was not started |
| `PAYMENT_REJECTED` | the spending policy or PAYG refused the payment; nothing was settled | the reason and any `policyViolations`; do not try another way |
| `PAYMENT_PENDING` | the payment outcome is not known yet | not confirmed; calling `activate_rental` again with the same `rentalId` reuses the same payment, it never pays twice |
| `TOKEN_RECOVERY_FAILED` | paid and confirmed, but the access key for the rental could not be fetched | calling `activate_rental` again is safe: nothing is paid or signed again |
| `READ_ONLY` | this session cannot reserve | use the `demo` profile |
| `CONFLICT` | the `requestId` was already used for a different request | use a new `requestId` for a new reservation |
| `RESERVATION_PENDING` | the reservation outcome is not known yet | retry with the same `requestId` |
| `PAYMENTS_DISABLED` | this session cannot pay | use the `demo` profile |
| `POLICY_DENIED` | the policy does not allow this | the reason; the policy is changed by its owner, not by the agent |
| `UPSTREAM_UNAVAILABLE` | a provider did not answer | which one; the state there is unknown; try later |
| `DEVICE_UNAVAILABLE` | the device did not answer | the operation may not have run; check before repeating |
| `RENTAL_NOT_ACTIVE` | the rental is not active (not paid yet, or already ended) | its current status from `get_rental` |
| `RENTAL_ENDED` | the rental has ended | nothing more can be done with it |
| `NOT_FOUND` | no such rental or resource for this renter | check the id; rentals of another profile are not visible |
| `NO_CREDENTIAL` | this session has no credential for that rental | it was reserved by another renter or profile |
| `BAD_CURSOR`, `BAD_REQUEST` | invalid input | correct the input |
| `INVALID_QUOTE`, `INVALID_UPSTREAM_RESPONSE`, `PROVIDER_MISMATCH`, `EVIDENCE_MODE_MISMATCH` | PAYG refused a provider answer as unsafe | nothing was paid on that basis; report it |
| `ILLEGAL_TRANSITION` | the action does not fit the rental's current state | its current status |
| `PERSISTENCE_FAILED`, `INTERNAL` | a local error | report it; do not assume the action happened |

Providers' own refusals are passed through with their code, for example `OCCUPIED` (someone else has it now), `HOLD_EXPIRED` (the reservation ran out before payment; reserve again), `NOT_ACTIVE`, `INVALID_DURATION`, `UNAUTHORIZED`. Explain them in plain words.

Any other code: quote it with its message and do not guess what happened.
