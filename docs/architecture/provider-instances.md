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
| `catalog` | Resources: `resourceId`, `type`, `title`, `pricing[{durationSec, amount}]` (USDC base units, string), `holdSec`, `operations`, optional `exclusive`, `device{model,firmware}` |

`resourceId` only has to be unique within one provider. Two providers can both offer `room-01`; their rentals, holds and tokens live in different databases and never resolve at the other provider.

The example `payTo` values are placeholders: the public keys are 32 repeated bytes, with valid checksums. Nobody holds their keys. Replace them with your own TestNet addresses.

## Running

```sh
export VENUE_PROVIDER_INTROSPECT_SECRET=... AV_PROVIDER_INTROSPECT_SECRET=... LIVESTREAM_PROVIDER_INTROSPECT_SECRET=...
mkdir -p data
npm run check:providers -- config/providers/venue.example.json config/providers/av.example.json config/providers/livestream.example.json
PROVIDER_CONFIG=config/providers/venue.example.json npm run start:server
PROVIDER_CONFIG=config/providers/venue.example.json npm run start:device
# ...repeat for each instance
```

`check:providers` exits 1 if two instances share a providerId, DB path, payTo, port (server or device), secret env var or secret value. It does not print secret values. Run it before you launch instances together. The servers do not coordinate with each other at runtime.

Without `PROVIDER_CONFIG`, the servers use the original env variables (`PROVIDER_ADDRESS`, `INTROSPECT_SECRET`, `DB_PATH`, `PORT`) and the single-resource demo catalogue (`dev-scope-01`). This is the fallback demo.

## Isolation evidence

`apps/rental-server/test/provider-instances.test.ts` runs three servers and three device simulators as loopback HTTP servers (mock facilitator, chain and algod):
- each instance serves only its own catalogue, and every resource has the instance's `payTo`;
- concurrent rentals of the same `room-01` on two providers both succeed, and each 402 quote and signed transfer pays the instance's own `payTo`;
- a rental, hold or access token from provider A is 404 / `unknown_token` at provider B;
- A's introspection secret gets 401 at B, and a device using A's secret against B fails closed (503);
- each instance has its own DB file, with no shared rental rows, and `payment_events.pay_to` holds only that instance's address;
- checker unit tests and the CLI run as a real process (exit 0 / exit 1, no secrets in output).
