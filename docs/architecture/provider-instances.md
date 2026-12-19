# Provider instances (Task 007.2, Gate C2)

The same `apps/rental-server` and `apps/device-sim` code runs as several independent providers. Instances differ only in configuration; there are no provider-specific code paths.

## Config file

One JSON file per instance (examples: `config/providers/*.example.json`), validated by `providerConfigSchema` in `apps/rental-server/src/provider-config.ts`. Unknown keys are rejected.

| Field | Meaning |
| --- | --- |
| `providerId` | Instance identity (`[a-z0-9-]`, unique among instances) |
| `payTo` | Provider's Algorand TestNet receive address; every resource and every 402 quote uses it |
| `port` | Rental-server HTTP port |
| `dbPath` | SQLite file; relative paths resolve against the config file's directory |
| `introspectSecretEnv` | Name of the env var holding this instance's device ↔ server secret (≥16 chars). The secret itself is never in the file |
| `device` | Optional `{ port, rentalServerUrl? }` for the device simulator (URL defaults to `http://127.0.0.1:<port>`) |
| `timing` | Optional `settleSafetySec`, `renewSafetySec`, `quoteSec` (defaults 15/45/60) |
| `catalog` | Resources: `resourceId`, `type`, `title`, `pricing[{durationSec, amount}]` (USDC base units, string), `holdSec`, `operations`, optional `exclusive`, `device{model,firmware}`, `resaleAllowed` (default `false`; explicit permission for a Composite Provider to compose/resell this resource, Task 007.3) |

`resourceId` only has to be unique within one provider. Two providers can both offer `room-01`; their rentals, holds and tokens live in different databases and never resolve at the other provider.

The example `payTo` values are placeholders: the public keys are 32 repeated bytes, with valid checksums. Nobody holds their keys. Replace them with your own TestNet addresses.

## Running

```sh
export VENUE_PROVIDER_INTROSPECT_SECRET=... AV_PROVIDER_INTROSPECT_SECRET=... LIVESTREAM_PROVIDER_INTROSPECT_SECRET=...
mkdir -p data
npm run providers:up -- config/providers/venue.example.json config/providers/av.example.json config/providers/livestream.example.json
```

`providers:up` (`apps/rental-server/src/launch-providers.ts`) works as follows:
- It validates every file and runs the conflict check first. On any conflict it aborts with exit 1 and starts nothing.
- For each instance it spawns `apps/rental-server/src/main.ts` and `apps/device-sim/src/main.ts` as separate OS processes. Each child is selected only by `PROVIDER_CONFIG=<file>`.
- Children inherit the launcher's environment and read their own secret from the env var their config names. Secrets never appear in argv and are never logged.
- Child output is forwarded with a `[providerId/role]` prefix. One `providers.ready` JSON line, which includes the child PIDs, is printed when every child is listening.
- SIGINT or SIGTERM sends SIGTERM to every child and waits for all to exit before the launcher exits. If a child exits on its own, the launcher logs `provider.exit` and leaves the others running. A child that dies before it is ready aborts the whole launch.
- A SIGKILL of the launcher itself cannot clean up its children.

You can also run the conflict check on its own (`npm run check:providers -- <files>`, exit 1 on conflict, no secret values printed). You can also start single instances by hand with `PROVIDER_CONFIG=<file> npm run start:server` and `npm run start:device`. The facilitator, algod and indexer URLs come from `FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL`, as before. Network and asset (TestNet USDC) are shared by all instances; the owner accepted this for the MVP.

Without `PROVIDER_CONFIG`, the servers use the original env variables (`PROVIDER_ADDRESS`, `INTROSPECT_SECRET`, `DB_PATH`, `PORT`) and the single-resource demo catalogue (`dev-scope-01`). This is the fallback demo.

## Isolation evidence

`apps/rental-server/test/provider-instances.test.ts` runs three servers and three device simulators as loopback HTTP servers (mock facilitator, chain and algod):
- each instance serves only its own catalogue, and every resource has the instance's `payTo`;
- concurrent rentals of the same `room-01` on two providers both succeed, and each 402 quote and signed transfer pays the instance's own `payTo`;
- a rental, hold or access token from provider A is 404 / `unknown_token` at provider B;
- A's introspection secret gets 401 at B, and a device using A's secret against B fails closed (503);
- each instance has its own DB file, with no shared rental rows, and `payment_events.pay_to` holds only that instance's address;
- checker unit tests and the CLI run as a real process (exit 0 / exit 1, no secrets in output).

`apps/rental-server/test/providers-launcher.test.ts` is the multi-process smoke test. It runs `launch-providers.ts` as a real process, which spawns 3 servers and 3 device-sims as separate processes. Their `FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL` point at one local mock HTTP server started by the test. Production code has no mock mode. The test checks that:
- 7 distinct live PIDs exist, with distinct DB files and payTo addresses, and no secret appears in `ps` args;
- concurrent `room-01` rentals on two providers succeed, and each 402 payTo is the provider's own;
- cross-provider tokens get 403, rentals get 404, and secrets get 401;
- killing the venue server leaves AV and livestream serving; a restarted venue server process (same config and DB) still has the ACTIVE rental, and the venue device accepts the token issued before the restart;
- SIGTERM to the launcher gives exit 0 and leaves no child PID alive;
- no secret appears in any output, and each DB holds only its own rentals.
