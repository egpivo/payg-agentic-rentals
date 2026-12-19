// Device simulator entry point.
//   RENTAL_SERVER_URL (default http://localhost:8402), INTROSPECT_SECRET (required), PORT (default 8403)
// Provider-instance mode (Task 007.2): PROVIDER_CONFIG=<file.json> supplies the devices (from the
// provider's catalogue), the port (device.port), the server URL (device.rentalServerUrl, default
// http://127.0.0.1:<port>) and the secret (from the env var the file names).
import { serve } from "@hono/node-server";
import { deviceSpecsOf, loadProviderConfig } from "@payg/rental-server";
import { createDeviceApp, DEFAULT_DEVICES } from "./app.ts";

const instance = process.env.PROVIDER_CONFIG ? loadProviderConfig(process.env.PROVIDER_CONFIG) : null;
if (instance && !instance.device) throw new Error(`${instance.source}: device section required to run device-sim`);
const secret = instance?.introspectSecret ?? process.env.INTROSPECT_SECRET ?? "";
if (secret.length < 16) throw new Error("INTROSPECT_SECRET must be at least 16 characters");
const port = instance?.device?.port ?? Number(process.env.PORT ?? 8403);
const app = createDeviceApp({
  rentalServerUrl:
    instance?.device?.rentalServerUrl ??
    (instance ? `http://127.0.0.1:${instance.port}` : (process.env.RENTAL_SERVER_URL ?? "http://localhost:8402")),
  introspectSecret: secret,
  devices: instance ? deviceSpecsOf(instance) : DEFAULT_DEVICES,
  log: (event, fields) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`),
});
serve({ fetch: app.fetch, port }, () =>
  process.stdout.write(`device-sim${instance ? ` [${instance.providerId}]` : ""} listening on :${port}\n`),
);
