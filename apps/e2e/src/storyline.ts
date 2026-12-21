// Task 010.2 (Gate D2): the customer storyline and fault drills on the multi-process topology.
//
// The customer is the REAL MCP binary (apps/rental-mcp/src/main.ts, PAYG_PAYMENT_MODE=mock),
// spawned as its own OS process and driven by the official MCP SDK client over stdio, using the
// standard tools only. Its provider URL and device URL are Composite A (media-campaign); in drill
// A it is a loopback relay in front of A that drops one activation response.
//
// Evidence comes from outside the customer: the mock facilitator ledger and call audit, each
// composite's orchestration DB (record, links, obligations, append-only events) and each
// primitive provider's DB (rentals, payment_events, releases), all opened READ-ONLY, plus the
// device-sim operation logs. Waiting is bounded condition polling (until()), never a fixed sleep.
//
// Nothing secret is put into the returned transcript: no access tokens, renterKeys, signed bytes,
// keys or introspection secrets (assertNoSecrets() checks the serialized transcript against the
// real values of this run). Signed payments appear as txId + sha256 of the signed bytes only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ENTRY, envIsolation, isAlive, NODE_ARGS, ROOT, type Topology, until } from "./topology.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// ------------------------------------------------------------------ transcript
export interface Step {
  scenario: string;
  step: string;
  [k: string]: unknown;
}
export class Transcript {
  readonly steps: Step[] = [];
  add(scenario: string, step: string, data: Record<string, unknown> = {}) {
    this.steps.push({ scenario, step, ...data });
  }
}

// ------------------------------------------------------------------ customer MCP
export interface Customer {
  name: string;
  home: string;
  providerUrl: string;
  client: Client;
  pid: number;
  exited: Promise<void>;
  stderr(): string;
  close(): Promise<void>;
}

export async function startCustomer(t: Topology, name: string, home: string, providerUrl: string): Promise<Customer> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...NODE_ARGS, ENTRY.mcp],
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      PAYG_PAYMENT_MODE: "mock",
      PAYG_PROVIDER_URL: providerUrl,
      PAYG_DEVICE_URL: providerUrl,
      PAYG_MCP_HOME: home,
      PAYG_MCP_CAPABILITY: "reserve",
      ...t.guardEnv(`customer-mcp:${name}`),
    },
    stderr: "pipe",
  });
  let err = "";
  transport.stderr?.on("data", (c) => {
    err += c.toString();
  });
  const client = new Client({ name: "d2-customer", version: "0.0.0" });
  await client.connect(transport);
  const pid = transport.pid as number;
  const exited = new Promise<void>((r) => {
    client.onclose = () => r();
  });
  // P1: the customer MCP holds no provider or composite secret (read from the OS).
  const env = envIsolation(t.secretOwners, pid, null);
  assert.deepEqual(env.foreignSecretNames, [], `customer ${name}: provider secrets in env`);
  assert.equal(env.foreignSecretValues, 0, `customer ${name}: provider secret values in env`);
  return { name, home, providerUrl, client, pid, exited, stderr: () => err, close: () => client.close() };
}

export type Envelope = { ok: boolean; mode?: string; data?: any; code?: string; message?: string; retryable?: boolean; details?: any };

export async function call(tr: Transcript, scenario: string, m: Customer, tool: string, args: Record<string, unknown> = {}) {
  const r = (await m.client.callTool({ name: tool, arguments: args })) as { content: { type: string; text: string }[] };
  const text = r.content.map((c) => c.text).join("");
  const env = JSON.parse(text) as Envelope;
  tr.add(scenario, `tool:${tool}`, { args, result: env });
  return env;
}

export const signedCount = (m: Customer) =>
  m
    .stderr()
    .split("\n")
    .filter((l) => l.includes('"event":"mock_signer.signed"')).length;
export const networkRefusedInMcp = (m: Customer) =>
  m
    .stderr()
    .split("\n")
    .filter((l) => l.includes('"event":"network.refused"')).length;

export function journal(m: Customer) {
  const j = spawnSync(process.execPath, [...NODE_ARGS, ENTRY.journal], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", PAYG_MCP_HOME: m.home, PAYG_PROVIDER_URL: m.providerUrl },
    encoding: "utf8",
  });
  assert.equal(j.status, 0, j.stderr);
  return JSON.parse(j.stdout).payments as { paymentId: string; state: string; txId: string | null; amount: string }[];
}
/** sha256 of the journaled signed bytes (the bytes themselves never leave this function). */
export function signedBytesSha(home: string): string[] {
  const p = JSON.parse(readFileSync(join(home, "payments.json"), "utf8")).payments as any[];
  return p.map((x) => sha256(String(x.signature?.signedTxnB64 ?? "")));
}
/** Secret values held by a customer home (for the leak check only). */
export function customerSecrets(home: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown, k = "") => {
    if (typeof v === "string") {
      if (/renterKey|accessToken|signedTxnB64|token|key/i.test(k) && v.length >= 16) out.push(v);
    } else if (Array.isArray(v)) for (const x of v) walk(x, k);
    else if (v && typeof v === "object") for (const [kk, vv] of Object.entries(v)) walk(vv, kk);
  };
  for (const f of ["secrets.json", "payments.json"]) {
    try {
      walk(JSON.parse(readFileSync(join(home, f), "utf8")));
    } catch {}
  }
  return out;
}

// ------------------------------------------------------------------ evidence readers (read-only)
const withDb = <T>(file: string, fn: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
};

export function compositeView(t: Topology, providerId: string, rentalId: string) {
  const c = t.composites.find((x) => x.providerId === providerId)!;
  return withDb(c.orchestrationDb, (db) => {
    const row = db.prepare("SELECT state, record_json FROM composite_rentals WHERE rental_id = ?").get(rentalId) as any;
    if (!row) return null;
    const rec = JSON.parse(row.record_json);
    const links = db
      .prepare(
        "SELECT key, role, provider_url, resource_id, component_rental_id, payment_tx_id FROM component_links WHERE rental_id = ? ORDER BY role",
      )
      .all(rentalId) as any[];
    const events = db.prepare("SELECT id, at, event, detail FROM composite_events WHERE rental_id = ? ORDER BY id").all(rentalId) as any[];
    const accounting = db
      .prepare("SELECT kind, role, amount, tx_id FROM accounting_entries WHERE rental_id = ? ORDER BY id")
      .all(rentalId) as any[];
    const refundIntent = db.prepare("SELECT tx_id, state FROM refund_intents WHERE rental_id = ?").get(rentalId) as any;
    return {
      providerId,
      rentalId,
      state: row.state as string,
      customerPaymentTxId: rec.customerPaymentTxId ?? null,
      refundTxId: rec.refundTxId ?? null,
      obligations: (rec.obligations ?? []).map((o: any) => ({
        id: o.id,
        kind: o.kind,
        target: o.target,
        state: o.state,
        evidence: o.evidence,
      })),
      links: links.map((l) => ({
        key: l.key as string,
        role: l.role,
        providerUrl: l.provider_url,
        resourceId: l.resource_id,
        componentRentalId: l.component_rental_id,
        paymentTxId: l.payment_tx_id,
      })),
      events: events.map((e) => ({ id: e.id, at: e.at, event: e.event, detail: e.detail ? JSON.parse(e.detail) : null })),
      accounting,
      refundIntent: refundIntent ? { txId: refundIntent.tx_id, state: refundIntent.state } : null,
    };
  });
}
export type CompositeView = NonNullable<ReturnType<typeof compositeView>>;

/** A rental as the provider's own DB records it (primitive providers and the composites' customer DBs). */
export function providerRental(dbPath: string, rentalId: string) {
  return withDb(dbPath, (db) => {
    const r = db
      .prepare("SELECT rental_id, resource_id, state, payer, amount, ended_at, end_reason FROM rentals WHERE rental_id = ?")
      .get(rentalId) as any;
    if (!r) return null;
    const payments = db
      .prepare("SELECT tx_id, kind, status, amount, pay_to FROM payment_events WHERE rental_id = ? ORDER BY tx_id")
      .all(rentalId) as any[];
    const release = db.prepare("SELECT created_at FROM releases WHERE rental_id = ?").get(rentalId) as any;
    return {
      rentalId: r.rental_id,
      resourceId: r.resource_id,
      state: r.state as string,
      payer: r.payer,
      amount: r.amount,
      endedAt: r.ended_at,
      endReason: r.end_reason,
      payments: payments.map((p) => ({ txId: p.tx_id, kind: p.kind, status: p.status, amount: p.amount, payTo: p.pay_to })),
      releaseRecordedAt: release?.created_at ?? null,
    };
  });
}

export async function facilitatorEvidence(t: Topology) {
  return (await (await fetch(`${t.facUrl}/_mock/evidence`)).json()) as {
    settlements: { seq: number; txId: string; payer: string; receiver: string; amount: string; signedTxnSha256: string }[];
    calls: { verify: { txId: string | null; isValid: boolean }[]; settle: { txId: string | null; success: boolean; replay?: true }[] };
    held: number;
  };
}

const deviceOps = (t: Topology, componentRentalId: string) =>
  t.providersUp.lines
    .filter((l) => l.includes('"event":"device.operation"') && l.includes(componentRentalId))
    .map((l) => {
      const j = JSON.parse(l.slice(l.indexOf("{")));
      return { device: l.slice(1, l.indexOf("]")), op: j.op, sequence: j.sequence };
    });

// ------------------------------------------------------------------ the tree of one customer rental
export interface Level {
  level: "A" | "B" | "primitive";
  providerId: string;
  role: string | null;
  rentalId: string;
  dbPath: string;
}
/** Walk A → B → primitives through the composites' component links. */
export function tree(t: Topology, rentalIdA: string): Level[] {
  const A = t.customerTarget;
  const out: Level[] = [{ level: "A", providerId: A.providerId, role: null, rentalId: rentalIdA, dbPath: A.dbPath }];
  const visit = (providerId: string, rentalId: string, depth: number) => {
    const v = compositeView(t, providerId, rentalId);
    if (!v) return;
    for (const l of v.links) {
      if (!l.componentRentalId) continue;
      const comp = t.composites.find((c) => c.url === l.providerUrl);
      const prim = t.primitives.find((p) => p.url === l.providerUrl);
      if (comp) {
        out.push({ level: "B", providerId: comp.providerId, role: l.role, rentalId: l.componentRentalId, dbPath: comp.dbPath });
        visit(comp.providerId, l.componentRentalId, depth + 1);
      } else if (prim)
        out.push({ level: "primitive", providerId: prim.providerId, role: l.role, rentalId: l.componentRentalId, dbPath: prim.dbPath });
    }
  };
  visit(A.providerId, rentalIdA, 0);
  return out;
}

export function levelStates(t: Topology, rentalIdA: string) {
  return tree(t, rentalIdA).map((n) => {
    const r = providerRental(n.dbPath, n.rentalId);
    const c = n.level === "primitive" ? null : compositeView(t, n.providerId, n.rentalId);
    return {
      level: n.level,
      providerId: n.providerId,
      role: n.role,
      rentalId: n.rentalId,
      providerState: r?.state ?? null,
      compositeState: c?.state ?? null,
      obligations: c?.obligations ?? [],
    };
  });
}

// ------------------------------------------------------------------ payment accounting
/**
 * Every payment of one customer rental tree: per payment exactly 1 authorization (the payer's
 * write-ahead intent), 1 signature, 1 settlement in the facilitator ledger (no replays counted as
 * settlements), and the provider's own payment record — all with the same txId.
 */
export async function paymentsOf(t: Topology, rentalIdA: string, customer: { txId: string; signatures: number; journal: number }) {
  const ev = await facilitatorEvidence(t);
  const nodes = tree(t, rentalIdA);
  const rows: Record<string, unknown>[] = [];
  const check = (
    payer: string,
    payee: string,
    txId: string,
    authorizations: number,
    signatures: number,
    dbPath: string,
    rentalId: string,
  ) => {
    const settled = ev.settlements.filter((s) => s.txId === txId);
    const settleCalls = ev.calls.settle.filter((s) => s.txId === txId && s.success && !s.replay).length;
    const replays = ev.calls.settle.filter((s) => s.txId === txId && s.replay).length;
    const prov = providerRental(dbPath, rentalId);
    const provPays = (prov?.payments ?? []).filter((p) => p.txId === txId);
    const row = {
      payer,
      payee,
      txId,
      signedTxnSha256: settled[0]?.signedTxnSha256 ?? null,
      amount: settled[0]?.amount ?? null,
      authorizations,
      signatures,
      settlements: settled.length,
      settleCalls,
      settleReplays: replays,
      providerRecords: provPays.length,
      providerStatus: provPays[0]?.status ?? null,
    };
    assert.equal(row.authorizations, 1, `${payer}→${payee}: authorizations`);
    assert.equal(row.signatures, 1, `${payer}→${payee}: signatures`);
    assert.equal(row.settlements, 1, `${payer}→${payee}: ledger settlements`);
    assert.equal(row.settleCalls, 1, `${payer}→${payee}: first-time settle calls`);
    assert.equal(row.providerRecords, 1, `${payer}→${payee}: provider payment records`);
    assert.equal(row.providerStatus, "confirmed", `${payer}→${payee}: provider payment status`);
    rows.push(row);
  };
  const A = nodes[0];
  check("customer-mcp", A.providerId, customer.txId, customer.journal, customer.signatures, A.dbPath, A.rentalId);
  for (const parent of nodes.filter((n) => n.level !== "primitive")) {
    const v = compositeView(t, parent.providerId, parent.rentalId)!;
    for (const l of v.links) {
      const child = nodes.find((n) => n.rentalId === l.componentRentalId)!;
      assert.ok(l.paymentTxId, `${parent.providerId}/${l.role}: payment txId`);
      const intents = v.events.filter((e) => e.event === "component.payment_intent" && e.detail?.role === l.role);
      // The signed component payment is persisted (component.payment_intent) BEFORE it is sent:
      // one intent = one authorization = one signature; never re-signed (payment_tx_id UNIQUE).
      check(parent.providerId, child.providerId, l.paymentTxId!, intents.length, intents.length, child.dbPath, child.rentalId);
    }
  }
  const all = rows.map((r) => r.txId as string);
  assert.equal(new Set(all).size, all.length, "no duplicate txId across the tree");
  return rows;
}

// ------------------------------------------------------------------ release evidence
/**
 * For every release obligation in the tree: (a) it was persisted (in the composite record) before
 * it was executed, (b) the underlying provider acknowledged it (component rental ENDED, release
 * recorded by the provider), (c) evidence is recorded at the composite layer (obligation done +
 * evidence string + obligation.done event) and at the provider layer.
 */
const TRANSITIONS = [
  "composite.ended",
  "composite.refund_owed",
  "composite.cancelled",
  "composite.degraded",
  "composite.recovery_resolved",
  "component.payment_refused",
  "composite.component_failed",
  "composite.preflight_failed",
];
export function releaseEvidence(t: Topology, rentalIdA: string, opts: { allowCancelled?: boolean } = {}) {
  const nodes = tree(t, rentalIdA);
  const out: Record<string, unknown>[] = [];
  for (const parent of nodes.filter((n) => n.level !== "primitive")) {
    const v = compositeView(t, parent.providerId, parent.rentalId)!;
    for (const o of v.obligations.filter((x: any) => x.kind === "release_component")) {
      const link = v.links.find((l) => l.key === o.target);
      assert.ok(link, `${parent.providerId}: obligation ${o.id} target ${o.target} has a link`);
      const child = nodes.find((n) => n.rentalId === link!.componentRentalId);
      const doneEv = v.events.find((e) => e.event === "obligation.done" && e.detail?.obligation === o.id);
      // (a) the first event whose saved record carried this obligation came before its execution:
      // the obligation is part of the record saved at the transition (composite.ended / refund_owed /
      // cancelled), and obligation.done is a later event in the append-only trace.
      const persistedEv = v.events.find((e) => TRANSITIONS.some((p) => e.event.startsWith(p)));
      const prov = child ? providerRental(child.dbPath, child.rentalId) : null;
      const row = {
        layer: parent.providerId,
        role: link!.role,
        obligation: o.id,
        state: o.state,
        evidence: o.evidence,
        persistedAtEvent: persistedEv ? { id: persistedEv.id, event: persistedEv.event } : null,
        executedAtEvent: doneEv ? { id: doneEv.id, via: doneEv.detail?.via ?? null } : null,
        component: child ? { providerId: child.providerId, rentalId: child.rentalId } : null,
        providerAck: prov
          ? { state: prov.state, endReason: prov.endReason, endedAt: prov.endedAt, releaseRecorded: prov.releaseRecordedAt !== null }
          : null,
      };
      assert.equal(o.state, "done", `${parent.providerId}/${link!.role}: obligation done`);
      assert.ok(o.evidence, `${parent.providerId}/${link!.role}: evidence`);
      assert.ok(
        persistedEv && doneEv && persistedEv.id < doneEv.id,
        `${parent.providerId}/${link!.role}: persisted before executed (${v.events.map((e) => e.event).join(",")})`,
      );
      assert.ok(prov, `${parent.providerId}/${link!.role}: provider record`);
      assert.ok(
        ["ENDED", ...(opts.allowCancelled ? ["EXPIRED"] : [])].includes(prov!.state),
        `${link!.role}: provider state ${prov!.state}`,
      );
      if (String(o.evidence).startsWith("released:")) assert.ok(prov!.releaseRecordedAt !== null, `${link!.role}: provider release record`);
      out.push(row);
    }
  }
  return out;
}

// ------------------------------------------------------------------ the happy path
export async function storyline(t: Topology, tr: Transcript) {
  const S = "storyline";
  const cfg = t.topo.customer;
  const home = t.customerHome("storyline", t.customerTarget.url);
  const m = await startCustomer(t, "storyline", home, t.customerTarget.url);
  tr.add(S, "customer.started", { pid: m.pid, providerUrl: m.providerUrl, deviceUrl: m.providerUrl });
  try {
    // 1. discover
    const list = await call(tr, S, m, "list_resources");
    assert.equal(list.ok, true);
    assert.ok(
      list.data.some((r: any) => r.resourceId === cfg.resourceId),
      "A lists the composite resource",
    );
    const res = await call(tr, S, m, "get_resource", { resourceId: cfg.resourceId });
    assert.equal(res.ok, true);
    // 2. reserve
    const r = await call(tr, S, m, "reserve_resource", {
      requestId: "d2-storyline-0001",
      resourceId: cfg.resourceId,
      durationSec: cfg.durationSec,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    const rentalId = r.data.rentalId as string;
    // 3. activate: one customer payment; A acquires B + ads, B acquires the three primitives
    let a = await call(tr, S, m, "activate_rental", { rentalId });
    if (!a.ok && a.code === "PAYMENT_PENDING")
      a = await until("activation", async () => {
        const x = await call(tr, S, m, "activate_rental", { rentalId });
        return x.ok ? x : null;
      });
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(a.data.state, "ACTIVE");
    const levels = await until("every level ACTIVE", () => {
      const ls = levelStates(t, rentalId);
      return ls.length === 1 + 2 + 3 && ls.every((l) => l.providerState === "ACTIVE" && (l.compositeState ?? "ACTIVE") === "ACTIVE")
        ? ls
        : null;
    });
    tr.add(S, "levels.active", { levels });
    // Task 011.0: the customer sees its payment evidence in the MOCK vocabulary only.
    const g = await call(tr, S, m, "get_rental", { rentalId });
    assert.equal(g.ok, true, JSON.stringify(g));
    assert.equal((g as any).mode, "MOCK");
    assert.equal(g.data.mode, "MOCK");
    assert.ok(g.data.payments.length >= 1);
    for (const p of g.data.payments) {
      assert.equal(p.evidenceSource, "mock");
      assert.equal(p.explorerUrl, null);
      assert.equal(p.confirmedRound, null);
      assert.equal(p.mock?.confirmation, "simulated_confirmed");
    }
    // 4. operate through A's token, down to the leaf devices
    const nodes = tree(t, rentalId);
    const opsEvidence: unknown[] = [];
    for (const op of cfg.operations) {
      const o = await call(tr, S, m, "operate_device", { rentalId, operation: op });
      assert.equal(o.ok, true, JSON.stringify(o));
      const leafRole = op.split("/").at(-2)!;
      const leaf = nodes.find((n) => n.level === "primitive" && n.role === leafRole)!;
      const leafOp = op.split("/").at(-1)!;
      const seen = await until(`leaf device op ${op}`, () => deviceOps(t, leaf.rentalId).find((d) => d.op === leafOp));
      opsEvidence.push({ operation: op, leaf: leaf.providerId, leafRentalId: leaf.rentalId, device: seen });
    }
    tr.add(S, "operations.reached_leaves", { operations: opsEvidence });
    // Review item 3: a composite forwards only to roles it owns and operations those components
    // authorize. Unknown roles/ops are refused at A (or B) and nothing reaches any device.
    const allDeviceOps = () => t.providersUp.lines.filter((l) => l.includes('"event":"device.operation"')).length;
    const forwarded = () =>
      tree(t, rentalId)
        .filter((n) => n.level !== "primitive")
        .reduce((k, n) => k + compositeView(t, n.providerId, n.rentalId)!.events.filter((e) => e.event === "access.forwarded").length, 0);
    const before = allDeviceOps();
    const fwdBefore = forwarded();
    const refused: unknown[] = [];
    for (const op of [
      "event/venue/power_on",
      "event/unknown/unlock",
      "unknown/publish",
      "ads/unlock",
      "event/venue",
      "venue/unlock",
      "unlock",
    ]) {
      const x = await call(tr, S, m, "operate_device", { rentalId, operation: op });
      assert.equal(x.ok, false, `refused: ${op}`);
      refused.push({ operation: op, code: x.code });
    }
    assert.equal(forwarded(), fwdBefore, "no refused operation was forwarded by A or B");
    // the A → B → device path is synchronous: a forwarded op would already be logged by the device
    const tick = await call(tr, S, m, "operate_device", { rentalId, operation: cfg.operations[0] });
    assert.equal(tick.ok, true);
    await until("control op logged", () => allDeviceOps() === before + 1);
    assert.equal(allDeviceOps(), before + 1, "no refused operation reached any device");
    tr.add(S, "operations.unauthorized_refused", { refused, deviceOperationsReached: 0 });
    // payments
    const j = journal(m);
    assert.equal(j.length, 1);
    assert.equal(j[0].state, "confirmed");
    assert.equal(j[0].txId, a.data.txId);
    const payments = await paymentsOf(t, rentalId, { txId: a.data.txId, signatures: signedCount(m), journal: j.length });
    assert.equal(payments.length, 6, "customer→A, A→B, A→ads, B→venue, B→av, B→livestream");
    tr.add(S, "payments", { payments });
    // 5. release cascades A → B → primitives
    const rel = await call(tr, S, m, "release_rental", { rentalId });
    assert.equal(rel.ok, true, JSON.stringify(rel));
    const ended = await until(
      "release cascade",
      () => {
        const ls = levelStates(t, rentalId);
        return ls.every((l) => l.providerState === "ENDED" && l.obligations.every((o: any) => o.state === "done")) ? ls : null;
      },
      30_000,
    );
    tr.add(S, "levels.released", { levels: ended });
    const releases = releaseEvidence(t, rentalId);
    assert.equal(releases.length, 5, "A: B + ads, B: venue + av + livestream");
    tr.add(S, "release.evidence", { releases });
    const after = await call(tr, S, m, "operate_device", { rentalId, operation: cfg.operations[0] });
    assert.equal(after.ok, false, "no access after release");
    assert.equal(signedCount(m), 1, "one signature in the customer MCP");
    assert.equal(networkRefusedInMcp(m), 0);
    return { rentalId, txId: a.data.txId as string, customerPid: m.pid, home };
  } finally {
    await m.close();
    await until("customer MCP exit", () => !isAlive(m.pid), 10_000);
  }
}

// ------------------------------------------------------------------ drill A: lost activation response
/** Loopback relay in front of A that drops the FIRST paid activation response after A answered 200. */
async function lossyRelay(target: string) {
  const state = { dropped: 0, droppedToken: null as string | null, droppedStatus: 0 };
  const readBody = (req: IncomingMessage) =>
    new Promise<Buffer>((r) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => r(Buffer.concat(chunks)));
    });
  const srv = createServer(async (req, res) => {
    const body = await readBody(req);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers))
      if (typeof v === "string" && !["host", "connection", "content-length"].includes(k)) headers[k] = v;
    let up: Response;
    try {
      up = await fetch(`${target}${req.url}`, { method: req.method, headers, body: body.length ? body : undefined });
    } catch {
      res.writeHead(502).end();
      return;
    }
    const text = await up.text();
    const paidActivate = req.method === "POST" && /^\/rentals\/[^/]+\/activate$/.test(req.url ?? "") && !!req.headers["payment-signature"];
    if (paidActivate && up.status === 200 && state.dropped === 0) {
      // A has activated (and acquired its whole tree) — the customer never sees the answer.
      state.dropped++;
      state.droppedStatus = up.status;
      try {
        state.droppedToken = JSON.parse(text).accessToken ?? null; // kept in memory only, to prove it is invalidated
      } catch {}
      req.socket.destroy();
      return;
    }
    const h: Record<string, string> = { "content-type": up.headers.get("content-type") ?? "application/json" };
    for (const k of ["payment-required", "payment-response"]) {
      const v = up.headers.get(k);
      if (v) h[k] = v;
    }
    res.writeHead(up.status, h);
    res.end(text);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return {
    url,
    state,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

export async function drillLostActivation(t: Topology, tr: Transcript, leaks: string[]) {
  const S = "drill-A:lost-activation-response";
  const cfg = t.topo.customer;
  const relay = await lossyRelay(t.customerTarget.url);
  const home = t.customerHome("drill-a", relay.url);
  const m = await startCustomer(t, "drill-a", home, relay.url);
  tr.add(S, "customer.started", { pid: m.pid, via: "loopback relay in front of A (drops one paid activation response)" });
  try {
    const r = await call(tr, S, m, "reserve_resource", {
      requestId: "d2-drill-a-0001",
      resourceId: cfg.resourceId,
      durationSec: cfg.durationSec,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    const rentalId = r.data.rentalId as string;
    const lost = await call(tr, S, m, "activate_rental", { rentalId });
    assert.equal(relay.state.dropped, 1, "the activation response was dropped");
    assert.equal(relay.state.droppedStatus, 200, "dropped AFTER A answered 200 (A activated)");
    assert.ok(relay.state.droppedToken, "A issued a token in the lost response");
    leaks.push(relay.state.droppedToken!);
    assert.equal(lost.ok, false, "the customer did not get an activation result");
    // A and its whole tree are ACTIVE although the customer never saw the response.
    const levels = await until("tree ACTIVE behind the lost response", () => {
      const ls = levelStates(t, rentalId);
      return ls.length === 6 && ls.every((l) => l.providerState === "ACTIVE" && (l.compositeState ?? "ACTIVE") === "ACTIVE") ? ls : null;
    });
    tr.add(S, "levels.active_before_recovery", { levels, customerResult: lost.code });
    // Recovery through the MCP client: activate_rental again → same payment (no re-sign) → rotation.
    const rec = await until("token recovery via activate_rental", async () => {
      const x = await call(tr, S, m, "activate_rental", { rentalId });
      return x.ok ? x : null;
    });
    assert.equal(rec.data.state, "ACTIVE");
    assert.equal(rec.data.tokenRecovered, true, "token recovered by access-token rotation");
    // the OLD token (from the lost response) is invalid at A's access gateway
    const old = await fetch(`${t.customerTarget.url}/device/${cfg.resourceId}/operations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${relay.state.droppedToken}`, "content-type": "application/json" },
      body: JSON.stringify({ operation: cfg.operations[0] }),
    });
    assert.equal(old.status, 403, "old token rejected");
    tr.add(S, "old_token.rejected", { status: old.status, body: await old.json() });
    const op = await call(tr, S, m, "operate_device", { rentalId, operation: cfg.operations[0] });
    assert.equal(op.ok, true, "rental usable with the rotated token");
    const j = journal(m);
    assert.equal(j.length, 1, "one payment id");
    assert.equal(signedCount(m), 1, "one signature");
    const payments = await paymentsOf(t, rentalId, { txId: rec.data.txId, signatures: signedCount(m), journal: j.length });
    tr.add(S, "payments", { payments, paymentId: j[0].paymentId });
    const rel = await call(tr, S, m, "release_rental", { rentalId });
    assert.equal(rel.ok, true);
    await until("release cascade", () =>
      levelStates(t, rentalId).every((l) => l.providerState === "ENDED" && l.obligations.every((o: any) => o.state === "done")),
    );
    tr.add(S, "release.evidence", { releases: releaseEvidence(t, rentalId) });
    leaks.push(...customerSecrets(home));
    return { rentalId };
  } finally {
    await m.close();
    await relay.close();
  }
}

const heldLines = (t: Topology) =>
  t.fac.lines.filter((l) => l.includes('"event":"mock_facilitator.settle_held"')).map((l) => JSON.parse(l) as { txId: string });

// ------------------------------------------------------------------ drill B: MCP SIGKILL after signing
export async function drillKillAfterSign(t: Topology, tr: Transcript, leaks: string[]) {
  const S = "drill-B:mcp-sigkill-after-signing";
  const cfg = t.topo.customer;
  const home = t.customerHome("drill-b", t.customerTarget.url);
  const m1 = await startCustomer(t, "drill-b-1", home, t.customerTarget.url);
  const r = await call(tr, S, m1, "reserve_resource", {
    requestId: "d2-drill-b-0001",
    resourceId: cfg.resourceId,
    durationSec: cfg.durationSec,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const rentalId = r.data.rentalId as string;
  // Hold exactly the next first-time settle (the customer payment) at the mock facilitator.
  const arm = (await (
    await fetch(`${t.facUrl}/_mock/hold-next-settle`, { method: "POST", body: JSON.stringify({ count: 1 }) })
  ).json()) as any;
  assert.equal(arm.armed, 1);
  const before = heldLines(t).length;
  const pending = m1.client.callTool({ name: "activate_rental", arguments: { rentalId } }).catch(() => null);
  const held = await until("customer settle held", () => (heldLines(t).length > before ? heldLines(t).at(-1)!.txId : null));
  // Kill point: signed (journaled) but not settled. Never before signing, never after settlement.
  const j1 = journal(m1);
  assert.equal(j1.length, 1);
  assert.ok(["signed", "submitted"].includes(j1[0].state), j1[0].state);
  assert.equal(j1[0].txId, held);
  assert.equal((await facilitatorEvidence(t)).settlements.filter((s) => s.txId === held).length, 0, "not settled at kill time");
  const bytes1 = signedBytesSha(home);
  const signed1 = signedCount(m1);
  assert.equal(signed1, 1);
  process.kill(m1.pid, "SIGKILL");
  await m1.exited;
  await pending;
  await until("killed MCP gone", () => !isAlive(m1.pid), 10_000);
  tr.add(S, "mcp.killed", {
    pid: m1.pid,
    signal: "SIGKILL",
    journalState: j1[0].state,
    paymentId: j1[0].paymentId,
    txId: held,
    signedTxnSha256: bytes1[0],
  });
  // Release the held settle; A completes the claim and acquires its tree for the parked request.
  const rel = (await (await fetch(`${t.facUrl}/_mock/release-settle`, { method: "POST" })).json()) as any;
  assert.equal(rel.released, 1);
  await until("A ACTIVE", () => compositeView(t, t.customerTarget.providerId, rentalId)?.state === "ACTIVE");
  // Restart on the same PAYG_MCP_HOME: startup recovery resolves the journaled payment (no signing).
  const m2 = await startCustomer(t, "drill-b-2", home, t.customerTarget.url);
  try {
    const j2 = journal(m2);
    assert.equal(j2.length, 1, "no new payment id");
    assert.deepEqual([j2[0].paymentId, j2[0].txId], [j1[0].paymentId, held]);
    const bytes2 = signedBytesSha(home);
    assert.deepEqual(bytes2, bytes1, "byte-identical signed transaction");
    const recovered = m2.stderr().includes('"event":"payment.recovered"');
    const a = await until("activation after restart", async () => {
      const x = await call(tr, S, m2, "activate_rental", { rentalId });
      return x.ok ? x : null;
    });
    assert.deepEqual([a.data.txId, a.data.paymentId], [held, j1[0].paymentId]);
    assert.equal(signedCount(m2), 0, "the restarted MCP never signs");
    const op = await call(tr, S, m2, "operate_device", { rentalId, operation: cfg.operations[0] });
    assert.equal(op.ok, true, "device operation after restart");
    const ev = await facilitatorEvidence(t);
    const settled = ev.settlements.filter((s) => s.txId === held);
    assert.equal(settled.length, 1, "exactly one settlement");
    tr.add(S, "recovered", {
      restartedPid: m2.pid,
      startupRecoveryLogged: recovered,
      paymentId: j2[0].paymentId,
      txId: held,
      journalState: journal(m2)[0].state,
      signedTxnSha256Before: bytes1[0],
      signedTxnSha256After: bytes2[0],
      facilitatorSignedTxnSha256: settled[0].signedTxnSha256,
      signatures: { killedProcess: signed1, restartedProcess: signedCount(m2) },
      tokenRecovered: a.data.tokenRecovered ?? false,
    });
    const payments = await paymentsOf(t, rentalId, { txId: held, signatures: signed1 + signedCount(m2), journal: j2.length });
    tr.add(S, "payments", { payments });
    const rr = await call(tr, S, m2, "release_rental", { rentalId });
    assert.equal(rr.ok, true);
    await until("release cascade", () =>
      levelStates(t, rentalId).every((l) => l.providerState === "ENDED" && l.obligations.every((o: any) => o.state === "done")),
    );
    tr.add(S, "release.evidence", { releases: releaseEvidence(t, rentalId) });
    leaks.push(...customerSecrets(home));
    return { rentalId };
  } finally {
    await m2.close();
  }
}

// ------------------------------------------------------------------ drill A (direct): no relay
/** Fingerprint (sha256 of the stored hash) of A's current customer access token for a rental. */
const tokenFingerprint = (t: Topology, rentalId: string) =>
  withDb(t.customerTarget.dbPath, (db) => {
    const rows = db.prepare("SELECT token_hash FROM access_tokens WHERE rental_id = ?").all(rentalId) as { token_hash: string }[];
    return rows.map((r) => sha256(r.token_hash));
  });

/**
 * Review item 4: the customer MCP is connected DIRECTLY to Composite A. The activation response is
 * lost after A has activated its whole tree: the customer settle is parked, the MCP is SIGKILLed
 * (its connection is gone), the settle is released, and A finishes activation and answers into the
 * closed connection. The restarted MCP (same PAYG_MCP_HOME) recovers the token by rotation.
 */
export async function drillLostActivationDirect(t: Topology, tr: Transcript, leaks: string[]) {
  const S = "drill-A-direct:lost-activation-response";
  const cfg = t.topo.customer;
  const home = t.customerHome("drill-a-direct", t.customerTarget.url);
  const m1 = await startCustomer(t, "drill-a-direct-1", home, t.customerTarget.url);
  tr.add(S, "customer.started", { pid: m1.pid, providerUrl: m1.providerUrl, via: "direct (no relay)" });
  const r = await call(tr, S, m1, "reserve_resource", {
    requestId: "d2-drill-ad-0001",
    resourceId: cfg.resourceId,
    durationSec: cfg.durationSec,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  const rentalId = r.data.rentalId as string;
  await fetch(`${t.facUrl}/_mock/hold-next-settle`, { method: "POST", body: JSON.stringify({ count: 1 }) });
  const before = heldLines(t).length;
  const pending = m1.client.callTool({ name: "activate_rental", arguments: { rentalId } }).catch(() => null);
  const txId = await until("customer settle held", () => (heldLines(t).length > before ? heldLines(t).at(-1)!.txId : null));
  const signed1 = signedCount(m1);
  assert.equal(signed1, 1);
  process.kill(m1.pid, "SIGKILL");
  await m1.exited;
  await pending;
  await until("MCP gone", () => !isAlive(m1.pid), 10_000);
  await fetch(`${t.facUrl}/_mock/release-settle`, { method: "POST" });
  // A activates the whole tree and answers into the closed connection: the response is lost.
  const levels = await until("tree ACTIVE with the response lost", () => {
    const ls = levelStates(t, rentalId);
    return ls.length === 6 && ls.every((l) => l.providerState === "ACTIVE" && (l.compositeState ?? "ACTIVE") === "ACTIVE") ? ls : null;
  });
  const oldToken = await until("A issued the customer token", () => {
    const f = tokenFingerprint(t, rentalId);
    return f.length === 1 ? f[0] : null;
  });
  tr.add(S, "response_lost_after_activation", { levels, txId, issuedTokenFingerprint: oldToken, killedPid: m1.pid });
  const m2 = await startCustomer(t, "drill-a-direct-2", home, t.customerTarget.url);
  try {
    const a = await until("token recovery", async () => {
      const x = await call(tr, S, m2, "activate_rental", { rentalId });
      return x.ok ? x : null;
    });
    assert.equal(a.data.state, "ACTIVE");
    assert.equal(a.data.tokenRecovered, true, "token recovered by rotation");
    assert.equal(a.data.txId, txId);
    const now = tokenFingerprint(t, rentalId);
    assert.equal(now.length, 1);
    assert.notEqual(now[0], oldToken, "rotation replaced the token");
    assert.ok(!now.includes(oldToken), "the old token's hash is gone: the old token is invalid");
    const op = await call(tr, S, m2, "operate_device", { rentalId, operation: cfg.operations[0] });
    assert.equal(op.ok, true, "rental usable after recovery");
    const j = journal(m2);
    assert.equal(j.length, 1, "one payment id");
    assert.equal(signedCount(m2), 0, "no new signature");
    const payments = await paymentsOf(t, rentalId, { txId, signatures: signed1 + signedCount(m2), journal: j.length });
    tr.add(S, "recovered", {
      tokenRecovered: true,
      oldTokenFingerprint: oldToken,
      newTokenFingerprint: now[0],
      oldTokenValid: false,
      signatures: { killedProcess: signed1, restartedProcess: signedCount(m2) },
      payments,
    });
    const rel = await call(tr, S, m2, "release_rental", { rentalId });
    assert.equal(rel.ok, true);
    await until("release cascade", () =>
      levelStates(t, rentalId).every((l) => l.providerState === "ENDED" && l.obligations.every((o: any) => o.state === "done")),
    );
    tr.add(S, "release.evidence", { releases: releaseEvidence(t, rentalId) });
    leaks.push(...customerSecrets(home));
    return { rentalId };
  } finally {
    await m2.close();
  }
}

// ------------------------------------------------------------------ drill C: component unavailable
export async function drillComponentUnavailable(t: Topology, tr: Transcript, leaks: string[]) {
  const S = "drill-C:component-unavailable";
  const cfg = t.topo.customer;
  const victim = t.topo.drills.componentUnavailable.providerId;
  const home = t.customerHome("drill-c", t.customerTarget.url);
  const m = await startCustomer(t, "drill-c", home, t.customerTarget.url);
  try {
    const r = await call(tr, S, m, "reserve_resource", {
      requestId: "d2-drill-c-0001",
      resourceId: cfg.resourceId,
      durationSec: cfg.durationSec,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    const rentalId = r.data.rentalId as string;
    const held = await until("every component HELD", () => {
      const ls = levelStates(t, rentalId);
      return ls.length === 6 && ls.filter((l) => l.level === "primitive").every((l) => l.providerState === "HELD") ? ls : null;
    });
    tr.add(S, "levels.held", { levels: held });
    // Customer pays; while its settle is parked, the leaf provider dies (before any acquisition).
    await fetch(`${t.facUrl}/_mock/hold-next-settle`, { method: "POST", body: JSON.stringify({ count: 1 }) });
    const before = heldLines(t).length;
    const act = call(tr, S, m, "activate_rental", { rentalId });
    const custTx = await until("customer settle held", () => (heldLines(t).length > before ? heldLines(t).at(-1)!.txId : null));
    await t.killPrimitive(victim);
    tr.add(S, "provider.killed", { providerId: victim, signal: "SIGKILL", customerTxId: custTx });
    await fetch(`${t.facUrl}/_mock/release-settle`, { method: "POST" });
    const a = await act;
    assert.notEqual(a.ok && a.data?.state, "ACTIVE", "the customer is never told ACTIVE");
    // A reaches the refund path; every acquired reservation is released or a durable obligation.
    const vA = await until(
      "A refund path with the refund obligation recorded",
      () => {
        const v = compositeView(t, t.customerTarget.providerId, rentalId);
        return v && ["REFUND_DUE", "REFUND_PENDING"].includes(v.state) && v.accounting.some((x: any) => x.kind === "customer_refund_owed")
          ? v
          : null;
      },
      30_000,
    );
    const again = await call(tr, S, m, "activate_rental", { rentalId });
    assert.notEqual(again.ok && again.data?.state, "ACTIVE", "still never ACTIVE");
    const levelsDown = levelStates(t, rentalId);
    tr.add(S, "refund_path", {
      customerResult: { ok: a.ok, code: a.code ?? null, state: a.data?.state ?? null },
      A: {
        state: vA.state,
        customerPaymentTxId: vA.customerPaymentTxId,
        refundTxId: vA.refundTxId,
        refundIntent: vA.refundIntent,
        accounting: vA.accounting,
      },
      levels: levelsDown,
    });
    assert.equal(vA.customerPaymentTxId, custTx);
    assert.ok(
      vA.accounting.some((x: any) => x.kind === "customer_refund_owed"),
      "refund obligation recorded (customer_refund_owed)",
    );
    assert.ok(!vA.accounting.some((x: any) => x.kind === "customer_refund_settled"), "no refund reported without tx evidence");
    assert.notEqual(vA.state, "REFUNDED");
    // the dead leaf's release is a durable outstanding obligation while its provider is down
    const outstanding = await until("victim release outstanding", () => {
      const ls = levelStates(t, rentalId);
      const obls = ls.flatMap((l) => l.obligations.map((o: any) => ({ ...o, at: l.providerId })));
      return obls.some((o) => o.state !== "done" && o.kind === "release_component") ? obls : null;
    });
    tr.add(S, "obligations.while_down", { obligations: outstanding });
    // Restore the provider: pending releases complete with evidence.
    const restored = await t.restorePrimitive(victim);
    tr.add(S, "provider.restored", { providerId: victim, pid: restored.pid });
    const final = await until(
      "obligations closed after restore",
      () => {
        const ls = levelStates(t, rentalId);
        return ls.every((l) => l.obligations.every((o: any) => o.kind !== "release_component" || o.state === "done")) ? ls : null;
      },
      60_000,
    );
    const vA2 = compositeView(t, t.customerTarget.providerId, rentalId)!;
    tr.add(S, "after_restore", {
      levels: final,
      A: {
        state: vA2.state,
        refundTxId: vA2.refundTxId,
        refundStatus: vA2.state === "REFUNDED" ? "refunded" : "owed (no refund evidence; manual refund settlement)",
      },
      releases: releaseEvidence(t, rentalId, { allowCancelled: true }),
    });
    assert.notEqual(vA2.state, "REFUNDED", "REFUNDED never without matching refund tx evidence");
    assert.equal(signedCount(m), 1, "one customer signature");
    const ev = await facilitatorEvidence(t);
    assert.equal(ev.settlements.filter((s) => s.txId === custTx).length, 1, "one customer settlement");
    leaks.push(...customerSecrets(home));
    return { rentalId, txId: custTx };
  } finally {
    await m.close();
  }
}

/** The serialized transcript must not contain any real secret value of this run. */
export function assertNoSecrets(serialized: string, secrets: string[]) {
  for (const s of secrets) if (s && s.length >= 16) assert.ok(!serialized.includes(s), "transcript contains a secret value");
}
