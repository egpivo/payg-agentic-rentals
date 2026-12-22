# Task 011 Phase 1C — AI Integration Plan (Claude Code + Codex)

Status: PLAN — for owner review. Nothing in this document is implemented yet.
Base: main `1b357f4` (Phase 1B merged as `2a19201`).
Mode: MOCK only. Gate E1 remains NOT AUTHORIZED.

## 1. Goal

A person should be able to open Claude Code or Codex, ask about the rentals they have, and get correct answers from PAYG:

- what they rented;
- what a composite rental contains;
- what has been paid and what evidence exists;
- what is still owed (refunds) or still to be released.

They should also be able to reserve, activate, use and release a rental through the agent. While this happens, the Phase 1B dashboard shows the same state.

The demo we are aiming for: one screen with the agent conversation, one with the dashboard. The agent reserves and activates a composite rental, the tree appears on the dashboard, the agent explains it, the agent releases it, and the dashboard shows every level ENDED.

## 2. Principles and the payment boundary

1. **One implementation.** Both clients talk to the existing `payg-rental` MCP server (`apps/rental-mcp`) over stdio. No client gets its own HTTP calls, payment code or state. Everything in `integrations/` is configuration, instructions and a launcher.
2. **One state.** The agent and the dashboard both read through `RentalReader` and the shared read model. Neither derives ACTIVE, settled or refunded on its own.
3. **No new payment path.**
   - `activate_rental` is the only tool that leads to a payment.
   - It goes through the existing coordinator, payment policy and `GuardedSigner`, which stay authoritative.
   - A client's "allow this tool?" prompt is a user-experience layer on top, never a replacement for the policy. Removing it must not make any payment possible that the policy would refuse.
   - No plugin file, skill, command or config contains a key, a policy or a signer setting.
4. **Client-neutral core.** Agent guidance, the launcher and the tests do not depend on Claude Code or Codex. The two client folders are thin adapters. Section 9 explains how a later client (ChatGPT, Grok, others) would reuse them.

## 3. What exists today (reused, not changed)

| Piece | Where | Used for |
|---|---|---|
| MCP server `payg-rental` | `apps/rental-mcp/src/server.ts` | All tools below |
| Read tools (Effects: none) | `list_resources`, `get_resource`, `get_rental`, `list_rentals`, `get_composition`, `get_payment_evidence`, `get_policy` | Inspecting state |
| Write tools (capability `reserve`) | `reserve_resource`, `activate_rental`, `operate_device`, `release_rental` | The rental lifecycle |
| Capability switch | `PAYG_MCP_CAPABILITY=readonly` (default) or `reserve` | Read-only vs full lifecycle |
| Mode switch | `PAYG_PAYMENT_MODE=mock` (required, no default) | MOCK disclosure |
| Local topology | `npm run demo:up` (prints the `PAYG_*` values and creates the customer MCP home) | Providers + composites |
| Dashboard | `npm run dashboard` (127.0.0.1, GET only) | Visual view of the same state |

No changes are planned to `apps/rental-mcp/src/payments/`, `GuardedSigner`, policy, `RentalReader` or the read model. If a small server change turns out to be needed (for example better tool descriptions), it will be listed in the implementation PR and kept outside the payment core.

## 4. Proposed layout

```
integrations/
  shared/
    payg-agent-guide.md        # canonical agent instructions (single source)
    bin/payg-mcp.mjs           # launcher: reads the local profile, starts the MCP binary
  claude-code/
    .claude-plugin/plugin.json # plugin manifest
    .mcp.json                  # one server: payg-rental → payg-mcp launcher
    skills/payg-rentals/SKILL.md   # generated from the shared guide
    commands/payg-status.md    # /payg-status: my rentals + anything needing attention
    commands/payg-tree.md      # /payg-tree <rentalId>: explain the composition
    commands/payg-dashboard.md # /payg-dashboard: give the dashboard URL
  codex/
    config.toml.example        # [mcp_servers.payg-rental] block
    AGENTS.md                  # generated from the shared guide
.claude-plugin/marketplace.json  # lets `claude plugin marketplace add <repo>` find the plugin
```

### 4.1 Launcher and local profile

Today every client would need the `PAYG_*` values copied by hand from `demo:up`. That is the "collection of config files" feel we want to avoid. Instead:

- `npm run demo:up` (and a new `npm run payg:up`, which is `demo:up` + dashboard) also writes a profile file to `~/.payg/profiles/demo.json`:
  - `mode: "mock"`, provider URL, device URL, MCP home path, capability, dashboard URL;
  - no secrets: the MCP home holds the renter key as today, the profile only points to it;
  - file mode 0600; the launcher refuses a profile that is group- or world-readable.
- `payg-mcp.mjs` reads the profile (`PAYG_PROFILE`, default `demo`), checks that every URL is loopback and that the mode is `mock`, sets the `PAYG_*` variables and `exec`s the same MCP binary that `npm run start:mcp` runs.
- If no profile exists or the topology is down, the MCP server still starts, and every tool returns a clear error: "PAYG is not running. Start it with `npm run payg:up`." The agent then tells the user that, instead of failing to load.

Both clients point at this one launcher, so there is exactly one place where configuration is resolved.

### 4.2 Claude Code plugin

- **Install from a clean clone:**
  1. `npm ci && npm run payg:up`
  2. `claude plugin marketplace add ./` then `claude plugin install payg-rentals`
  3. Open Claude Code and ask "What am I renting?"
- **Plugin contents:**
  - the MCP server (via `.mcp.json`);
  - one skill with the agent guide, which Claude loads when the conversation is about rentals, payments or the dashboard;
  - three slash commands for the common questions.
- No hooks. No automatic actions.

### 4.3 Codex

- **Install:**
  1. Same first step (`npm run payg:up`).
  2. `codex mcp add payg-rental -- node <repo>/integrations/shared/bin/payg-mcp.mjs`, or paste `config.toml.example` into `~/.codex/config.toml`.
  3. Codex reads `integrations/codex/AGENTS.md` when started in the repo. The guide's text is also exposed through the server's existing `instructions`, so it reaches Codex outside the repo too.
- Codex has no plugin package equivalent to Claude Code's; that is a client difference, not a PAYG difference. The tools, guide and launcher are the same.

## 5. Tool discovery and permissions

| Layer | Read tools | Write tools |
|---|---|---|
| MCP server capability | always available | only with `PAYG_MCP_CAPABILITY=reserve` |
| Tool annotations (already present) | `readOnlyHint: true` | `readOnlyHint: false`; `activate_rental` also says it creates a MOCK payment |
| Claude Code permissions | the plugin's docs suggest allow-listing the read tools | never allow-listed by us; every call asks the user |
| Codex | read tools may be auto-approved | approval required for each call |
| Payment policy + `GuardedSigner` | n/a | final authority; unchanged |

- The default profile written by `payg:up` uses capability `reserve`, because the demo needs the lifecycle. A `readonly` profile is also written; see owner decision C-D2.
- The agent guide tells the agent to state the expected cost and that it is MOCK before calling `activate_rental`, and to wait for the user's explicit yes. This is guidance, not a control. The controls are the client approval prompt and the policy.

## 6. Agent instructions (the shared guide)

One file, `integrations/shared/payg-agent-guide.md`, covering:

- **What PAYG is,** in three sentences, including "Rentals of Rentals": a composite rental is made of independent rentals from other providers.
- **Vocabulary the agent must keep exactly:**
  - LIVE / STALE / UNKNOWN freshness;
  - PARTIAL means part of the tree could not be read;
  - only `mock` evidence means "settled (MOCK, simulated)";
  - mock_pending, none, unlabeled and legacy_unlabeled are never described as paid;
  - REFUND_DUE "owed, not sent", REFUND_PENDING "submitted, not verified", REFUNDED "refunded (MOCK)".
- **MOCK disclosure:** every answer that mentions money or evidence says MOCK. The agent never mentions an explorer link, block round or real funds in MOCK mode.
- **Never guess:** if a tool returns UNKNOWN or an error, say so; never fill in a state.
- **Workflows** (each a short sequence of tool calls with what to say):
  1. "What am I renting?" → `list_rentals` → summary by category.
  2. "What is inside my event package?" → `get_composition` → tree, providers, what is acquired.
  3. "Have I paid? Is it confirmed?" → `get_payment_evidence` → amounts with evidence labels.
  4. "Rent X for 30 minutes" → `list_resources` → `reserve_resource` → explain cost and policy (`get_policy`) → user confirms → `activate_rental` → `get_composition`.
  5. "One provider is down, what is affected?" → `get_composition` → nodes UNKNOWN, PARTIAL.
  6. "I'm done" → `release_rental` → `get_composition` → confirm every level ENDED and releases recorded.
  7. "Do I have refunds pending?" → `list_rentals` (refund category) → `get_payment_evidence`.
  8. "Show me" → dashboard URL from the profile.
- **Errors:** a table from each `ToolError` code (for example PAYMENTS_DISABLED, NO_CREDENTIAL, UPSTREAM_UNAVAILABLE, RENTAL_NOT_ACTIVE, RENTAL_ENDED) to what the agent should tell the user and what they can do. The codes will be taken from the server, not invented; a test fails if the server has a code the table does not cover.

The Claude Code skill and Codex `AGENTS.md` are generated from this file by `npm run integrations:build`. A test fails if the generated files are out of date.

## 7. Acceptance gates

All gates run in MOCK on the real local topology, with the real MCP binary started exactly as each client would start it.

### C1 — Packaging

- The plugin manifest, `.mcp.json`, skill and commands match the documented Claude Code plugin format; `claude plugin validate` is run if the installed CLI provides it.
- The Codex `config.toml.example` parses as TOML and its `mcp_servers.payg-rental` entry is correct.
- Generated guide copies are current.
- Nothing under `integrations/` contains a key, token, renter key, `testnet`, a non-loopback URL or a payment setting.

### C2 — Launch exactly as the client would

- A test reads the `command`/`args` from `.mcp.json` and from the Codex TOML, spawns them, connects with the official MCP SDK client over stdio, and lists the tools.
- Expected tool list for `reserve` and for `readonly` profiles; every tool's annotations as in section 5.
- Launcher refusals: missing profile (clear error from tools), non-loopback URL, mode other than mock, profile file readable by others.

### C3 — Workflows end to end

- Through the launched binary, run workflows 1–8 from section 6 as scripted tool-call sequences on the two-level topology (Composite A → Composite B + provider → three providers).
- Every answer is checked against the dashboard API for the same moment: same rentals, same tree, same states, same evidence labels.
- This is a scripted MCP client, not a language model. It proves the integration and the data, not the agent's wording.

### C4 — Failure and MOCK disclosure

- Provider down → UNKNOWN + PARTIAL through the tool, and the dashboard shows the same.
- Topology not running → every tool returns the "start PAYG" error; the server does not crash.
- Capability `readonly` → write tools absent.
- Every tool result carries `mode: MOCK`; no output contains an explorer URL or a round.

### C5 — Payment boundary

- Calling `activate_rental` through the plugin path with a policy that denies the payment → refused by the policy, with zero signer calls.
- Side-effect counters (payments, signing, settlement, refund submissions, token rotations) unchanged by every read workflow.
- Payment core and `GuardedSigner` diff = 0.
- Secret scan of every tool output, MCP log and generated file.

### C6 — Clean-environment install and recorded sessions

- From a fresh clone with an empty temporary `HOME`: `npm ci`, `npm run payg:up`, install the Claude Code plugin and the Codex config, and run C2 against the installed copies.
- Recorded sessions with the real clients, one each for Claude Code and Codex, following workflows 4 → 2 → 3 → 6, with dashboard screenshots taken at the same moments. This needs owner decision C-D1.

### C7 — Regression

`npm ci`, typecheck, lint, build, full tests ×3, `demo:e2e` ×3, `demo:visibility`, `demo:dashboard`, `npm audit`, `git diff --check`, no leftover processes.

## 8. Documentation and demo materials

- `docs/integrations/README.md`: one page, "Use PAYG from your AI agent": install for each client in three steps, the eight questions you can ask, what MOCK means, how to open the dashboard.
- `npm run demo:agent`: starts the topology and the dashboard, writes the profile, prints the dashboard URL and a short script of what to ask the agent.
- `docs/demo/agent/`: the recorded Claude Code and Codex transcripts (secrets removed, checked by the C5 scan) and matching dashboard screenshots.
- Roadmap row 011.1C and an audit-log entry.

## 9. Future clients (not in this phase)

- **Any local MCP client** (Cursor, other IDEs, other CLIs): uses the same launcher command. No new code.
- **ChatGPT, Grok and other hosted clients:** need a remote MCP endpoint (Streamable HTTP) with authentication. That is Phase 2 work (remote MCP, OAuth) and needs its own security review. This phase avoids blocking it:
  - the guide is plain Markdown and already reaches clients through the server's `instructions`;
  - the launcher only chooses the transport and configuration; it holds no logic;
  - C3's scripted workflows can run unchanged against a remote transport later.

## 10. Scope

In scope: `integrations/`, the launcher and profile, the guide and its build step, the `payg:up` and `demo:agent` scripts, tests C1–C7, docs and demo materials.

Not in scope, not authorized:
- TestNet or MainNet; real signing or transactions; keys or keystores; deployment.
- Changes to the payment core, `GuardedSigner` or policy.
- Remote MCP, OAuth, ChatGPT or Grok integration; MCP Apps (embedded UI).
- New tools beyond the existing ones (no renew or cancel).
- Any automatic action: no hooks, nothing that calls write tools without a user request.

## 11. Estimate

One implementation Draft PR, about 2–3 days:

| Step | Time |
|---|---|
| Launcher, profile, `payg:up` | 0.5 day |
| Shared guide, build step, Claude Code plugin, Codex config | 0.5–1 day |
| Tests C1–C5, C7 | 1 day |
| Clean install and recorded sessions (C6), docs and demo | 0.5 day |

## 12. Owner decisions

- **C-D1 — Recorded sessions with real clients.** Running Claude Code and Codex for the C6 transcripts sends the conversation to the model providers (Anthropic, OpenAI). PAYG itself still talks only to loopback, and the content is MOCK data with secrets removed. Recommendation: allow it, for the recorded sessions only; automated tests (C1–C5) use a scripted MCP client and need no model access.
- **C-D2 — Default capability of the demo profile.** Recommendation: `reserve` for the demo profile, so the agent can run the whole lifecycle, plus a `readonly` profile documented as the safe default for exploring. The alternative is `readonly` by default with an explicit switch.
- **C-D3 — Plugin distribution.** Recommendation: keep the plugin in this repo, installable with `claude plugin marketplace add ./`. Publishing to a public marketplace is out of scope.
- **C-D4 — Local profile file.** Recommendation: approve `~/.payg/profiles/*.json` (no secrets, 0600) as the single configuration source for all clients. The alternative is environment variables copied into each client's config, which is what we want to avoid.
