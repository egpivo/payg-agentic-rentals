// Composite topology without URLs (Task 015 CF-3, design §2.4 item 2: "bundled configs carry provider
// ids, not URLs"). The Node example configs (config/composites/*.example.json) name each component
// by a loopback URL (port). This pure function validates them with the Node schema and maps every
// such URL, once, to an instance id of the bundled topology; the canonical per-tenant URL is built
// later (topology.ts `compositeInstanceFor`).
//
// It runs in the generator (`generate.ts`), which writes the committed `bundled-composites.json`;
// Worker bundles import only that URL-free JSON. No I/O, no randomness.
import { type CompositeConfigFile, compositeConfigSchema } from "../../composite-provider/src/config.ts";
import type { ProviderConfigFile } from "../../rental-server/src/provider-config.ts";
import type { Role } from "./identity.ts";

export interface InstanceRef {
  role: Role;
  id: string;
}

export interface ComponentRef {
  role: string;
  provider: InstanceRef;
  access: InstanceRef;
  resourceId: string;
  durationSec: number;
}

type ResourceCfg = CompositeConfigFile["resources"][number];

/** A composite config with `publicUrl` removed and every component URL replaced by an instance ref. */
export interface CompositeRef {
  cfg: Omit<CompositeConfigFile, "publicUrl" | "resources"> & {
    resources: (Omit<ResourceCfg, "components"> & { components: ComponentRef[] })[];
  };
}

const loopbackPort = (url: string): number | null => {
  const m = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(url);
  return m ? Number(m[1]) : null;
};

export function compositeRefs(providers: readonly ProviderConfigFile[], rawComposites: readonly unknown[]): CompositeRef[] {
  const byPort = new Map<number, InstanceRef>();
  const claim = (port: number, target: InstanceRef) => {
    if (byPort.has(port)) throw new Error(`port ${port} is used twice in the bundled topology`);
    byPort.set(port, target);
  };
  const providerIds = new Set(providers.map((p) => p.providerId));
  for (const p of providers) {
    claim(p.port, { role: "p", id: p.providerId });
    if (p.device) claim(p.device.port, { role: "d", id: p.providerId });
  }
  const parsed = rawComposites.map((raw) => compositeConfigSchema.parse(raw));
  const seen = new Set<string>();
  for (const c of parsed) {
    if (providerIds.has(c.providerId)) throw new Error(`composite id ${c.providerId} collides with a provider id`);
    if (seen.has(c.providerId)) throw new Error(`duplicate composite ${c.providerId} in the bundled topology`);
    seen.add(c.providerId);
    if (loopbackPort(c.publicUrl) !== c.port) throw new Error(`${c.providerId}: publicUrl must name its own port`);
    claim(c.port, { role: "p", id: c.providerId });
  }
  const resolve = (where: string, url: string): InstanceRef => {
    const port = loopbackPort(url);
    const t = port === null ? undefined : byPort.get(port);
    if (!t) throw new Error(`${where}: ${url} is not an instance of the bundled topology`);
    return { ...t };
  };
  return parsed.map(({ publicUrl: _publicUrl, resources, ...rest }) => ({
    cfg: {
      ...rest,
      resources: resources.map(({ components, ...r }) => ({
        ...r,
        components: components.map((x) => ({
          role: x.role,
          provider: resolve(`${rest.providerId}/${r.resourceId}/${x.role}`, x.providerUrl),
          access: resolve(`${rest.providerId}/${r.resourceId}/${x.role}`, x.accessUrl),
          resourceId: x.resourceId,
          durationSec: x.durationSec,
        })),
      })),
    },
  }));
}
