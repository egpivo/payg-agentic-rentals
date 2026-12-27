// Structured logger for Workers (Task 015 CF-2): one JSON line per event on console, values under
// sensitive keys redacted with the provider's own `redact` (tokens, keys, secrets, signatures).
import { type Logger, redact } from "../../rental-server/src/util.ts";

export function workersLogger(scope: string): Logger {
  const emit = (level: string, event: string, fields?: Record<string, unknown>) =>
    console.log(JSON.stringify({ t: new Date().toISOString(), level, scope, event, ...redact(fields) }));
  return { info: (e, f) => emit("info", e, f), warn: (e, f) => emit("warn", e, f) };
}
