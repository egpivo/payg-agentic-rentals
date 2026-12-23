// `npm run demo:holds` (Task 011 Phase 1C): evidence for payg:up's agent-paced holds.
// Reserve the demo composite through the plugin's launcher and do not pay. Check that the holds
// nest at every level, wait for the 120 s customer hold to run out, then check that every level
// expired or was released, that nothing was paid, signed or settled, and that the resource can be
// reserved again. Takes about 2.5 minutes; MOCK, 127.0.0.1 only. Writes p1c-holds-run.json.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch } from "./integration-check.ts";
import { AGENT_HOLDS, startPayg } from "./payg.ts";
import { call, Transcript } from "./storyline.ts";
import { ROOT, until } from "./topology.ts";
import { sideEffectCounters } from "./visibility.ts";

const OUT = process.env.DEMO_OUT_DIR ?? join(ROOT, "docs/demo/agent");
const walk = (n: any, out: any[] = []) => {
  out.push(n);
  for (const c of n.children ?? []) walk(c, out);
  return out;
};

const oldHome = process.env.HOME;
const home = mkdtempSync(join(tmpdir(), "payg-holds-home-"));
chmodSync(home, 0o700);
process.env.HOME = home;
const tr = new Transcript();
const p = await startPayg({ dashboardPort: 0 });
const s = await launch("codex", home);
try {
  const before = await sideEffectCounters(p.t, [s]);
  const cfg = p.t.topo.customer;
  const r = await call(tr, "holds", s, "reserve_resource", {
    requestId: "p1c-holds-0001",
    resourceId: cfg.resourceId,
    durationSec: cfg.durationSec,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const rentalId = r.data.rentalId as string;
  const now = Math.floor(Date.now() / 1000);
  const held = await call(tr, "holds", s, "get_composition", { rentalId });
  const nodes = walk(held.data.root);
  const holds = nodes.map((n) => ({
    path: n.path || "(root)",
    kind: n.kind,
    status: n.rentalStatus,
    holdUntil: n.holdUntil,
    secondsLeft: n.holdUntil ? n.holdUntil - now : null,
  }));
  // Root hold ≈ 120 s; every component that is already held outlasts its parent.
  const root = holds[0];
  assert.equal(root.status, "HELD");
  assert.ok(
    root.secondsLeft !== null && root.secondsLeft > AGENT_HOLDS.compositeSec["media-campaign"] - 10,
    `root hold ${root.secondsLeft}s`,
  );
  const nesting: string[] = [];
  for (const n of nodes)
    for (const c of n.children ?? [])
      if (n.holdUntil && c.holdUntil) {
        assert.ok(c.holdUntil > n.holdUntil, `${c.path} hold ends after ${n.path || "(root)"}`);
        nesting.push(`${c.path} (${c.holdUntil - now}s) > ${n.path || "(root)"} (${n.holdUntil - now}s)`);
      }

  // Wait out the customer hold, then for every level to settle.
  const expired = await until(
    "every level expired or released",
    async () => {
      const c = await call(tr, "holds", s, "get_composition", { rentalId });
      if (!c.ok) return null;
      const ns = walk(c.data.root);
      const done =
        ns[0].rentalStatus === "EXPIRED" &&
        ns.every((n) => n.freshness === "LIVE" && !["HELD", "ACTIVE", "SETTLING", "ACQUIRING"].includes(n.rentalStatus)) &&
        ns.every((n) => n.releaseObligations.every((o: any) => o.state === "done" || o.state === "none"));
      return done ? c : null;
    },
    (AGENT_HOLDS.compositeSec["media-campaign"] + 120) * 1000,
    2000,
  );
  const after = walk(expired.data.root).map((n) => ({
    path: n.path || "(root)",
    status: n.rentalStatus,
    obligations: n.releaseObligations.map((o: any) => `${o.role}:${o.state}`),
  }));
  const counters = await sideEffectCounters(p.t, [s]);
  assert.equal(counters.customerSignatures, before.customerSignatures, "nothing signed");
  assert.equal(counters.facilitatorSettlements, before.facilitatorSettlements, "nothing settled");
  assert.equal(counters.providerPayments, before.providerPayments, "no provider payment");
  const again = await call(tr, "holds", s, "reserve_resource", {
    requestId: "p1c-holds-0002",
    resourceId: cfg.resourceId,
    durationSec: cfg.durationSec,
  });
  assert.equal(again.ok, true, `resource reservable again: ${JSON.stringify(again)}`);
  const result = {
    notice: "MOCK, 127.0.0.1 only. payg:up agent-paced holds: reserve without paying, wait for expiry.",
    configuredHoldsSec: AGENT_HOLDS,
    reservedAt: new Date(now * 1000).toISOString(),
    holdsAtReservation: holds,
    nesting,
    expiredAt: new Date().toISOString(),
    afterExpiry: after,
    payments: {
      signatures: counters.customerSignatures - before.customerSignatures,
      settlements: counters.facilitatorSettlements - before.facilitatorSettlements,
      providerPayments: counters.providerPayments - before.providerPayments,
    },
    reservableAgain: again.ok,
  };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "p1c-holds-run.json"), `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(
    `${JSON.stringify({ event: "demo_holds.pass", nesting, afterExpiry: after.map((a) => `${a.path}:${a.status}`) })}\n`,
  );
} finally {
  await s.close().catch(() => {});
  await p.stop();
  process.env.HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
}
