// Device simulator entry point.
//   RENTAL_SERVER_URL (default http://localhost:8402), INTROSPECT_SECRET (required), PORT (default 8403)
import { serve } from "@hono/node-server";
import { createDeviceApp, DEFAULT_DEVICES } from "./app.ts";

const secret = process.env.INTROSPECT_SECRET ?? "";
if (secret.length < 16) throw new Error("INTROSPECT_SECRET must be at least 16 characters");
const port = Number(process.env.PORT ?? 8403);
const app = createDeviceApp({
  rentalServerUrl: process.env.RENTAL_SERVER_URL ?? "http://localhost:8402",
  introspectSecret: secret,
  devices: DEFAULT_DEVICES,
  log: (event, fields) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`),
});
serve({ fetch: app.fetch, port }, () => process.stdout.write(`device-sim listening on :${port}\n`));
