// Read-side helpers for the CF-3 D2 E2E (Task 015): the Workers port of the tree/evidence readers in
// apps/e2e/src/storyline.ts. The Node E2E opens provider and composite SQLite files read-only; here
// the same rows come from each DO's test-build-only `dumpTables()` RPC (design §5.1).
import { parseCanonical } from "../../src/identity.ts";
import { instanceKind } from "../../src/topology.ts";
import type { Cf3, Dump } from "./cf3-harness.ts";

export const A_ID = "media-campaign";

const parseJson = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : (v ?? null));

export function compositeView(dump: Dump, rentalId: string) {
  const row = (dump.composite_rentals ?? []).find((r) => r.rental_id === rentalId);
  if (!row) return null;
  const rec = parseJson(row.record_json);
  const links = (dump.component_links ?? [])
    .filter((l) => l.rental_id === rentalId)
    .sort((a, b) => String(a.role).localeCompare(String(b.role)))
    .map((l) => ({
      key: l.key as string,
      role: l.role as string,
      providerUrl: l.provider_url as string,
      componentRentalId: (l.component_rental_id ?? null) as string | null,
      paymentTxId: (l.payment_tx_id ?? null) as string | null,
      renterKey: l.renter_key as string,
    }));
  const events = (dump.composite_events ?? [])
    .filter((e) => e.rental_id === rentalId)
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((e) => ({ id: Number(e.id), event: e.event as string, detail: parseJson(e.detail) }));
  return {
    rentalId,
    state: row.state as string,
    customerPaymentTxId: (rec.customerPaymentTxId ?? null) as string | null,
    refundTxId: (rec.refundTxId ?? null) as string | null,
    obligations: (rec.obligations ?? []).map((o: any) => ({
      id: o.id,
      kind: o.kind,
      target: o.target,
      state: o.state,
      evidence: o.evidence,
    })),
    links,
    events,
    accounting: (dump.accounting_entries ?? []).filter((x) => x.rental_id === rentalId),
    refundIntent: (dump.refund_intents ?? []).find((x) => x.rental_id === rentalId) ?? null,
  };
}

export function providerRental(dump: Dump, rentalId: string) {
  const r = (dump.rentals ?? []).find((x) => x.rental_id === rentalId);
  if (!r) return null;
  return {
    rentalId,
    state: r.state as string,
    payer: r.payer as string,
    endReason: r.end_reason ?? null,
    payments: (dump.payment_events ?? [])
      .filter((p) => p.rental_id === rentalId)
      .map((p) => ({ txId: p.tx_id, kind: p.kind, status: p.status })),
    releaseRecorded: (dump.releases ?? []).some((x) => x.rental_id === rentalId),
  };
}

export interface Level {
  level: "A" | "B" | "primitive";
  id: string;
  role: string | null;
  rentalId: string;
  dump: Dump;
  view: ReturnType<typeof compositeView>;
}

/** Walk A -> B -> primitives through the composites' component links (fresh dumps). */
export async function tree(cf: Cf3, tenant: string, rentalIdA: string): Promise<Level[]> {
  const dumpA = await cf.dump("composite", tenant, A_ID);
  const out: Level[] = [{ level: "A", id: A_ID, role: null, rentalId: rentalIdA, dump: dumpA, view: compositeView(dumpA, rentalIdA) }];
  const visit = async (view: ReturnType<typeof compositeView>) => {
    for (const l of view?.links ?? []) {
      if (!l.componentRentalId) continue;
      const t = parseCanonical(l.providerUrl);
      if (!t || t.tenant !== tenant) throw new Error(`link outside the tenant: ${l.providerUrl}`);
      const kind = instanceKind(t.id);
      const dump = await cf.dump(kind === "composite" ? "composite" : "provider", tenant, t.id);
      const v = kind === "composite" ? compositeView(dump, l.componentRentalId) : null;
      out.push({ level: kind === "composite" ? "B" : "primitive", id: t.id, role: l.role, rentalId: l.componentRentalId, dump, view: v });
      if (v) await visit(v);
    }
  };
  await visit(out[0].view);
  return out;
}

export async function levelStates(cf: Cf3, tenant: string, rentalIdA: string) {
  return (await tree(cf, tenant, rentalIdA)).map((n) => ({
    level: n.level,
    id: n.id,
    role: n.role,
    rentalId: n.rentalId,
    providerState: providerRental(n.dump, n.rentalId)?.state ?? null,
    compositeState: n.view?.state ?? null,
    obligations: n.view?.obligations ?? [],
  }));
}
