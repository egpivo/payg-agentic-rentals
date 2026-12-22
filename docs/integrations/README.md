# Use PAYG from your AI agent (Claude Code, Codex)

PAYG Agentic Rentals runs on your machine in **MOCK mode**. Payments are simulated: no blockchain, no real money, no real transactions. Your agent can rent composite services (rentals of rentals), explain what they are made of, show payment evidence, use them and release them. The dashboard shows the same state while you talk to the agent.

## 1. Start PAYG

```sh
npm ci
npm run payg:up
```

`payg:up` starts the local providers, the dashboard (http://127.0.0.1:8790/) and writes two profiles to `~/.payg/profiles/`. Keep it running. Ctrl+C stops everything and removes the profiles.

`payg:up` uses the demo topology with longer reservation holds, so a person or an agent has time to read the quote and confirm before paying: providers hold for 300 s, the event package for 260 s, the media campaign for 120 s (the scripted demo uses 25 s). Prices, durations and the spending policy are unchanged. A rental lasts 3 minutes.

## 2. Install the plugin (once)

One plugin, `payg-rentals`, works in both clients. It is installed from this repository; it is not published anywhere.

**Claude Code**

```sh
claude plugin marketplace add /path/to/payg-agentic-rentals
claude plugin install payg-rentals@payg-local
```

**Codex**

```sh
codex plugin marketplace add /path/to/payg-agentic-rentals
codex plugin add payg-rentals@payg-local
```

Restart the client after installing.

## 3. Ask

- "What can I rent?"
- "Rent the media campaign for 3 minutes."
- "What is inside my rental? Is every part acquired?"
- "Have I paid, and is it confirmed?"
- "Start the livestream."
- "Which services are affected if the livestream provider goes down?"
- "Do I have any refunds pending?"
- "I'm done. Release it and check everything underneath was released."

In Claude Code, `/payg-status`, `/payg-tree <rentalId>` and `/payg-dashboard` are shortcuts for the common questions.

Open the dashboard next to the agent: it refreshes every 5 seconds and shows the same rentals, tree, payment evidence and obligations.

## Profiles

| Profile | Can do | Use |
|---|---|---|
| `demo` (default) | full lifecycle: reserve, activate (MOCK payment), operate, release | the demo |
| `readonly` | inspect only; the tools that change a rental are not offered | exploring safely |

Choose with `PAYG_PROFILE=readonly` in the environment that starts the client, for example `PAYG_PROFILE=readonly claude` or `PAYG_PROFILE=readonly codex`.

Each profile has its own renter identity: rentals and payments of one profile are not visible from another. A profile file contains no secret; it points to the profile's MCP home, where the renter key is kept (0600) as before.

## Who decides payments

- The agent can request a rental and an activation. It cannot pay by any other route: the plugin contains no payment code, keys or policy.
- `activate_rental` is the only tool that pays. The local spending policy and the guarded signer inside PAYG decide every payment. A denied payment is refused with nothing signed or settled.
- Your client's "allow this tool?" prompt is a convenience, not a payment control. Even a pre-approved tool cannot make PAYG pay what the policy refuses.
- Suggested Claude Code setting: allow the read tools (`list_resources`, `get_resource`, `list_rentals`, `get_rental`, `get_composition`, `get_payment_evidence`, `get_policy`) and keep asking for `reserve_resource`, `activate_rental`, `operate_device` and `release_rental`.

## How it fits together

```
Claude Code ─┐                                   ┌─ dashboard (127.0.0.1:8790, GET only)
             ├─ payg-rentals plugin              │
Codex ───────┘   skill (how to explain states)   │
                 bin/payg.mjs ── profile ──► payg-rental MCP server ──► providers (127.0.0.1)
                                                 │   RentalReader (same read model as the dashboard)
                                                 └─ payment policy + GuardedSigner (unchanged)
```

- **One plugin, two manifests:** `integrations/payg-rentals/.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` share the skill (`skills/payg-rentals/SKILL.md`) and the launcher (`bin/payg.mjs`).
- **The launcher** reads `~/.payg/profiles/<name>.json` and starts the existing MCP server. Before starting anything it checks that the profile and its folder are private to you, the mode is MOCK, every URL is loopback and `payg:up` is still running. It passes PAYG only `PATH`, `HOME` and the profile's values, so API keys in the client's environment never reach PAYG.
- **When PAYG is not running** (or a profile fails a check), the launcher offers a single tool, `get_setup_status`, that tells the agent why and what to do. No rental is touched.
- **Other MCP clients** can use the same launcher: `node integrations/payg-rentals/bin/payg.mjs mcp` over stdio. Hosted clients (ChatGPT, Grok) need a remote MCP endpoint with authentication; that is a later phase.

## Hold expiry evidence

`npm run demo:holds` reserves the media campaign through the launcher without paying, checks that the holds nest at every level, waits for the 120 s hold to run out, and checks that every level expired and was released, that nothing was paid, signed or settled, and that the resource can be reserved again (`docs/demo/agent/p1c-holds-run.json`).

## Recorded sessions

`docs/demo/agent/` holds one recorded Claude Code session and one Codex session, with a dashboard screenshot after each step. They were recorded with `PAYG_RECORD_REAL_AGENTS=1 npm run demo:agent`.

**Data notice:** recording sends the conversation (prompts, tool results and answers) to Anthropic and OpenAI. PAYG data is MOCK and stays on 127.0.0.1. The recordings are scrubbed of local paths and scanned for secrets. Every turn is checked automatically, and the run fails on any problem: the agent's tree must match the dashboard read right after the turn, provider counts must match the tree, operations must be authorized paths that succeed, and MOCK must be named whenever money is mentioned. The results are in the transcript. For the non-interactive recording the PAYG tools are pre-approved on the command line. For Codex, the plugin is installed into your Codex config for the recording and removed afterwards, if it was not already installed.

## Tests

`apps/e2e/test/p1c-integration.test.ts` (part of `npm test`):

- **C1–C5:** the MCP server is started exactly as each client's plugin config says, with an empty temporary HOME. The test runs the full lifecycle through the Claude Code config, then the Codex config, and checks that both clients and the dashboard return the same state. It also covers:
  - provider outage;
  - launcher refusals;
  - a policy-denied payment with zero signatures;
  - read-only enforcement;
  - profile isolation;
  - a secret scan.
- **C6a:** installs the plugin with the real `claude` and `codex` CLIs into an empty HOME and runs PAYG from the installed copies. This test is skipped when the CLIs are not installed, as in CI.
