// Bundled, non-secret topology for the Workers build (Task 015 CF-2, design §1.3 last row and §2.4
// item 2): the provider instances of `config/providers/*.example.json`, imported statically at build
// time and validated with the same schema the Node launcher uses. Bundled configs carry provider ids,
// never URLs; the canonical URL is built per tenant. The Node-only fields (port, dbPath,
// introspectSecretEnv) are ignored here: storage is the ProviderDO and the introspection secret is
// derived per instance (secrets.ts).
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

export const providerConfig = (id: string): ProviderConfigFile | undefined => PROVIDERS.get(id);

/** A device exists for a provider whose bundled config has a `device` section. */
export const hasDevice = (id: string): boolean => PROVIDERS.get(id)?.device !== undefined;
