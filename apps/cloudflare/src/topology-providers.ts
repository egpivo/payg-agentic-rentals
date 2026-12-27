// The bundled primitive provider instances (Task 015 CF-2, design §1.3 last row and §2.4 item 2):
// `config/providers/*.example.json`, imported statically at build time and validated with the same
// schema the Node launcher uses. These files carry ports, never URLs. The Node-only fields (port,
// dbPath, introspectSecretEnv) are not used for storage or secrets on Workers.
import ads from "../../../config/providers/ads.example.json" with { type: "json" };
import av from "../../../config/providers/av.example.json" with { type: "json" };
import livestream from "../../../config/providers/livestream.example.json" with { type: "json" };
import venue from "../../../config/providers/venue.example.json" with { type: "json" };
import { type ProviderConfigFile, providerConfigSchema } from "../../rental-server/src/provider-config.ts";

const RAW: unknown[] = [venue, av, livestream, ads];

function load(): ReadonlyMap<string, ProviderConfigFile> {
  const out = new Map<string, ProviderConfigFile>();
  for (const raw of RAW) {
    const cfg = providerConfigSchema.parse(raw);
    if (out.has(cfg.providerId)) throw new Error(`duplicate providerId ${cfg.providerId} in the bundled topology`);
    out.set(cfg.providerId, cfg);
  }
  return out;
}

/** Validated once per isolate (pure: no I/O, no randomness). */
export const PROVIDERS: ReadonlyMap<string, ProviderConfigFile> = load();
