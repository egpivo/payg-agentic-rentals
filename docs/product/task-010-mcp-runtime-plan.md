# Task 010 — MCP Runtime Integration & Local Recursive E2E (plan)

Status: PLAN, awaiting owner approval. Base: `main` `83610d2` (566/566 tests).
Gates: **D1 Runtime Integration → D2 Local E2E → E1 TestNet (separate owner authorization)**.

## 1. Gap (verified on `main`)

| Area | Today | Gap |
|---|---|---|
| MCP entry `apps/rental-mcp/src/main.ts` | Builds `RentalAgent` and registers the read/reserve tools only. | It never constructs `RentalLifecycle` or a `PaymentCoordinator`, so `activate_rental`, `operate_device` and `release_rental` are never registered in the real binary. |
| Payment backend at runtime | `GuardedSigner` with a mock backend exists only in tests; `KeystoreSigningBackend` is live-only. | The runtime has no explicit **mock payment mode**. |
| Provider `rental-server/src/main.ts` | `FACILITATOR_URL` defaults to a live public facilitator. | A local run could reach a live service by default. It must fail closed. |
| Composite `main.ts` | Runs with mock settlement. | No launcher starts a full A → B → 3 primitives topology. |
| Release cascade | Composite `release` records `release_component` obligations that reconcile performs. | It is not shown end-to-end across real processes. |

## 2. Scope

**Do not change** the merged payment core: coordinator, journal, `GuardedSigner`, policy, validators and recovery. Do not change the composition domain rules.

### D1 — Runtime Integration
1. Add an explicit runtime mode `PAYG_PAYMENT_MODE=mock|live` to the MCP config. There is no default. `live` is refused unless an explicit operator flag is set, and it stays unauthorized until Gate E1.
2. `main.ts` (mode `mock`) wires `RentalLifecycle` + `PaymentCoordinator` + `GuardedSigner` + a **mock signing backend** + the existing provider transport, and registers the lifecycle tools. The journal lives under `PAYG_MCP_HOME`.
3. On start, recovery runs the existing pending-payment recovery before tools are served. It never re-signs.
4. Provider `main.ts`: remove the live facilitator default. Require `FACILITATOR_URL` explicitly. Add a loopback **mock facilitator** process (`start:mock-facilitator`) that settles mock payments with deterministic evidence.
5. No secrets in argv or env. The mock backend uses an ephemeral in-memory key per process.

### D2 — Local Recursive E2E
1. Add a launcher `npm run demo:up`: mock facilitator, 3 independent primitive providers (venue, AV, livestream; separate DBs, payTo and secrets), Composite B (event-production), and Composite A (media-campaign, which rents B plus ads), all on loopback. One command, with clean shutdown.
2. A scripted **MCP client** (official SDK over stdio, spawning the real MCP binary) runs the demo storyline using only the standard tools:
   1. Discover: `list_resources` / `get_resource` on Composite A.
   2. `reserve_resource`, then `activate_rental`, with one customer payment.
   3. A acquires B, and B acquires the 3 primitives, each paid by the owning agency (mock).
   4. `operate_device` through A's access token, which is forwarded and re-observed down the tree.
   5. `release_rental`, which cascades: A releases B, B releases the primitives, and every release obligation is closed with provider evidence.
3. Fault drills on the same topology: lost activation response (token rotation), MCP process kill and restart mid-payment (recovery, no second signature), component unreachable (deadline → refund with independent releases).
4. Evidence: one transcript per run (tool calls, per-level state, per-payment sign = 1 / settle = 1, journal hashes) saved under `docs/demo/`. This is also the hackathon demo script.

## 3. Acceptance

| Gate | Criteria |
|---|---|
| **D1** | The real MCP binary exposes the lifecycle tools in mock mode. Live mode is refused without an explicit flag. A provider without `FACILITATOR_URL` refuses to start. Existing 566 tests plus new runtime tests pass. Payment-core files are unchanged (diff check). |
| **D2** | `demo:up` + the scripted client complete the six-step storyline across separate OS processes. Release cascades to all leaves with evidence. Each fault drill passes. 3 consecutive green runs. No non-loopback connection (asserted). |
| **E1** | Not part of Task 010. It needs separate owner authorization for accounts, funding, keystore, opt-in and the first transaction. |

## 4. Risks and open decisions

- **Customer UX:** the customer MCP binds to one provider URL (Composite A). That fits the demo. Multi-provider discovery is out of scope.
- **Live facilitator default:** removing it changes provider start-up behaviour. Small, but it needs owner acknowledgement.
- **Release latency:** the cascade completes by reconcile polling (about 5 s per level). The demo shows it as eventually consistent, with status visible.
- **Dec 24 checkpoint:** D1 is about 1 day and D2 about 1–2 days. D2 is the demo that matters; E1 is not on the critical path for the checkpoint.

## 5. Proposed execution

Two Draft PRs: **010.1 (D1)**, then **010.2 (D2)** stacked after 010.1 merges (no stacked branches this time). Stop at each gate for owner review.
