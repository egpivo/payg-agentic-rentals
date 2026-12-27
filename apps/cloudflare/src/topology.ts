// Bundled, non-secret topology for the Workers build (Task 015 CF-2/CF-3, design §1.3 last row and
// §2.4 item 2): the primitive provider instances (`topology-providers.ts`) and the D2 composites
// (`bundled-composites.ts`, URL-free: component references are instance ids). Bundled configs carry
// provider ids, never URLs; the canonical URL `https://payg.internal/t/<tenant>/{p|d}/<id>` is built
// per tenant. Storage is the DO and secrets are derived per instance (secrets.ts), so the Node-only
// config fields (port, dbPath, introspectSecretEnv, secretsKeyFile) are not used here.
import type { CompositeInstance } from "../../composite-provider/src/config.ts";
import type { ProviderConfigFile } from "../../rental-server/src/provider-config.ts";
import { BUNDLED_COMPOSITES } from "./bundled-composites.ts";
import type { CompositeRef, InstanceRef } from "./composite-refs.ts";
import { canonicalUrl } from "./identity.ts";
import { PROVIDERS } from "./topology-providers.ts";

export { PROVIDERS };

export const providerConfig = (id: string): ProviderConfigFile | undefined => PROVIDERS.get(id);

/** A device exists for a provider whose bundled config has a `device` section. */
export const hasDevice = (id: string): boolean => PROVIDERS.get(id)?.device !== undefined;

/** The bundled composites (Composite B `event-production`, Composite A `media-campaign`). */
export const COMPOSITES: ReadonlyMap<string, CompositeRef> = new Map(BUNDLED_COMPOSITES.map((c) => [c.cfg.providerId, c]));

/** Which role script serves `/t/<tenant>/p/<id>`. */
export function instanceKind(id: string): "primitive" | "composite" | undefined {
  if (PROVIDERS.has(id)) return "primitive";
  if (COMPOSITES.has(id)) return "composite";
  return undefined;
}

/**
 * The composite's configuration for one tenant: every URL is that tenant's canonical URL, so the
 * composite (behind its tenant-confined fetch) can only ever address its own tenant's instances.
 * `dbPath` is a placeholder (storage is the CompositeDO) and is never opened.
 */
export function compositeInstanceFor(tenant: string, id: string, introspectSecret: string): CompositeInstance {
  const b = COMPOSITES.get(id);
  if (!b) throw new Error(`unknown composite ${id}`);
  const url = (t: InstanceRef) => canonicalUrl(tenant, t.role, t.id);
  return {
    ...b.cfg,
    publicUrl: canonicalUrl(tenant, "p", id),
    dbPath: `durable-object:${id}`,
    secretsKeyFile: undefined,
    introspectSecret,
    source: `bundled:${id}`,
    resources: b.cfg.resources.map((r) => ({
      ...r,
      components: r.components.map((c) => ({
        role: c.role,
        providerUrl: url(c.provider),
        accessUrl: url(c.access),
        resourceId: c.resourceId,
        durationSec: c.durationSec,
      })),
    })),
  };
}
