// Test world for the Composite Provider (Gate C3): three primitive providers built from the
// example provider configs (rental-server + device-sim each, separate DBs, real HTTP servers on
// loopback), and Composite Provider instances built from composite configs, all talking over
// real HTTP through the ordinary protocol. Payments are MOCK (MockFacilitator + MockChain per
// provider, local mock algod). One FakeClock drives everyone: no sleeps, deterministic.
import { readFileSync, writeSync } from "node:fs";
import type { Server } from "node:http";
import type { Socket } from "node:net";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { createDeviceApp } from "@payg/device-sim";
import { createProviderInstance, deviceSpecsOf, type Logger, parseProviderConfig } from "@payg/rental-server";
import { createPortAllocator } from "../../e2e/src/ports.ts";
import {
  axferOf,
  FakeClock,
  json,
  MockChain,
  MockFacilitator,
  newKey,
  newRenterKey,
  privateTempDir,
  signFor,
  startMockAlgod,
} from "../../rental-server/test/helpers.ts";
import { parseCompositeConfig } from "../src/config.ts";
import { type CompositeDeps, createCompositeProvider } from "../src/instance.ts";
import type { RefundSettlement } from "../src/settlement.ts";

const REPO = resolve(import.meta.dirname, "../../..");

/** Process-wide: no port is handed out twice in this test process (so never twice in one World). */
export const freePort = createPortAllocator();

/**
 * Dedup cannot stop another socket (a port-0 listener or an outbound connection's ephemeral port)
 * from taking a released port before we bind it. If the first bind fails with EADDRINUSE, build the
 * provider once more on fresh ports; the failed attempt's endpoints/DBs stay registered and are
 * closed with the World. Any other error, or a second EADDRINUSE, propagates.
 */
async function retryOnAddrInUse<T>(build: () => Promise<T>): Promise<T> {
  try {
    return await build();
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw e;
    return build();
  }
}

// ---- Teardown diagnostics (CI hang investigation, remediation-c3) ----------------------------
// Quiet on success. Verbose (stderr) when a start/stop/close step exceeds its limit, when the
// test closes a world with requests still in flight (it timed out or failed mid-request), or
// always with PAYG_TEST_DIAG=1. Output written after the runner's file-level --test-timeout kills
// the process is discarded, so test files set a shorter in-process timeout (see remediation-c3).
const DIAG = process.env.PAYG_TEST_DIAG === "1";
const STEP_TIMEOUT_MS = Number(process.env.PAYG_TEST_STEP_TIMEOUT_MS ?? 10_000);
const liveWorlds = new Set<World>();

/** Counts of libuv handles/requests keeping the event loop alive, by type (e.g. TCPServerWrap). */
export function activeResources(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of process.getActiveResourcesInfo()) out[r] = (out[r] ?? 0) + 1;
  return out;
}
function diffResources(before: Record<string, number>, after: Record<string, number>) {
  const d: Record<string, number> = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const n = (after[k] ?? 0) - (before[k] ?? 0);
    if (n !== 0) d[k] = n;
  }
  return d;
}
function diag(msg: string, detail: unknown) {
  // Synchronous, so the line is on the pipe before any subsequent failure/exit.
  writeSync(2, `[world-diag] ${msg} ${JSON.stringify(detail)}\n`);
}
/** Resolve p, or fail after ms with a diagnostic dump (the timer is unref'd: it never holds the loop). */
async function within<T>(p: Promise<T>, label: string, state: () => unknown, ms = STEP_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      diag(`TIMEOUT ${label} after ${ms}ms`, {
        state: state(),
        resources: activeResources(),
        worlds: [...liveWorlds].map((w) => w.state()),
      });
      reject(new Error(`${label} did not complete within ${ms}ms (see [world-diag] on stderr)`));
    }, ms);
    timer.unref();
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
/** A started HTTP server that can be stopped (all connections cut) and started again on the same port. */
class Endpoint {
  private server: Server | null = null;
  /** Open server-side sockets and in-flight requests (diagnostics only). */
  private readonly sockets = new Set<Socket>();
  private readonly inflight = new Map<number, { method: string; path: string; since: number }>();
  private reqSeq = 0;
  constructor(
    readonly port: number,
    private fetchFn: (req: Request) => Response | Promise<Response>,
  ) {}
  get url() {
    return `http://127.0.0.1:${this.port}`;
  }
  setFetch(f: (req: Request) => Response | Promise<Response>) {
    this.fetchFn = f;
  }
  state() {
    const now = Date.now();
    return {
      port: this.port,
      listening: !!this.server,
      sockets: this.sockets.size,
      inflight: [...this.inflight.values()].map((r) => ({ ...r, ageMs: now - r.since, since: undefined })),
    };
  }
  async start() {
    const s = serve({
      fetch: async (req) => {
        const id = ++this.reqSeq;
        this.inflight.set(id, { method: req.method, path: new URL(req.url).pathname, since: Date.now() });
        try {
          return await this.fetchFn(req);
        } finally {
          this.inflight.delete(id);
        }
      },
      port: this.port,
      hostname: "127.0.0.1",
    }) as unknown as Server;
    s.on("connection", (sock: Socket) => {
      this.sockets.add(sock);
      sock.once("close", () => this.sockets.delete(sock));
    });
    // A bind error (e.g. EADDRINUSE) rejects instead of leaving "listening" pending forever.
    await within(
      new Promise<void>((resolve, reject) => {
        s.once("listening", () => resolve());
        s.once("error", reject);
      }),
      `Endpoint.start(${this.port})`,
      () => this.state(),
    );
    this.server = s;
  }
  async stop() {
    const s = this.server;
    if (!s) return;
    this.server = null;
    await within(
      new Promise<void>((r) => {
        s.close(() => r());
        s.closeAllConnections();
      }),
      `Endpoint.stop(${this.port})`,
      () => ({ ...this.state(), serverConnections: (s as any)._connections }),
    );
  }
}

/** Wire a MockFacilitator to a MockChain: a successful settle puts the tx "on chain" (harness pattern). */
function mockNetwork(clock: FakeClock) {
  const facilitator = new MockFacilitator();
  const chain = new MockChain();
  facilitator.onSuccess = (p, txId) => {
    if (!chain.autoConfirm || chain.results.has(txId)) return;
    const a = axferOf(p);
    chain.results.set(txId, {
      status: "found",
      tx: {
        txId,
        confirmedRound: ++chain.round,
        roundTime: clock.t,
        sender: a.sender,
        receiver: a.receiver,
        assetId: a.assetId,
        amount: a.amount,
      },
    });
  };
  return { facilitator, chain };
}

export type Primitive = Awaited<ReturnType<World["primitive"]>>;
export type Composite = Awaited<ReturnType<World["composite"]>>;

export class World {
  readonly clock = new FakeClock();
  /** Every log line of every provider in this world (tests assert secrets never appear). */
  readonly logLines: string[] = [];
  readonly logger: Logger = {
    info: (event, fields) => {
      this.logLines.push(JSON.stringify({ event, ...fields }));
    },
    warn: (event, fields) => {
      this.logLines.push(JSON.stringify({ event, ...fields }));
    },
  };
  readonly dir = privateTempDir("payg-c3-");
  algod!: Awaited<ReturnType<typeof startMockAlgod>>;
  private readonly endpoints: Endpoint[] = [];
  private readonly closers: (() => void)[] = [];
  private seq = 0;

  private baseline: Record<string, number> = {};
  private closed = false;

  async init() {
    this.baseline = activeResources();
    liveWorlds.add(this);
    this.algod = await startMockAlgod();
    return this;
  }

  /** Diagnostic snapshot: every endpoint's sockets/in-flight requests and the resource delta. */
  state() {
    return {
      dir: this.dir,
      closed: this.closed,
      endpoints: this.endpoints.map((e) => e.state()),
      resourcesSinceInit: diffResources(this.baseline, activeResources()),
    };
  }

  async close() {
    const errors: unknown[] = [];
    // Requests still in flight at teardown mean the test ended (timed out / failed) mid-request.
    const busy = this.endpoints.some((e) => e.state().inflight.length > 0);
    if (busy) diag("close: requests still in flight", this.state());
    // Every step runs even if an earlier one fails, so one stuck server cannot leak the rest.
    for (const e of this.endpoints) await e.stop().catch((err) => errors.push(err));
    for (const c of this.closers) {
      try {
        c();
      } catch (err) {
        errors.push(err);
      }
    }
    this.algod?.close();
    this.closed = true;
    liveWorlds.delete(this);
    if (DIAG || errors.length) {
      // Let close callbacks of already-closed handles run before sampling.
      await new Promise((r) => setTimeout(r, 50));
      diag(errors.length ? "close FAILED" : "close ok", {
        errors: errors.map(String),
        resourcesSinceInit: diffResources(this.baseline, activeResources()),
        endpoints: this.endpoints.map((e) => e.state()),
      });
    }
    if (errors.length) throw errors[0];
  }

  /** One primitive provider (rental-server + device-sim) from config/providers/<name>.example.json. */
  primitive(name: string, patch: (raw: any) => any = (r) => r) {
    return retryOnAddrInUse(() => this.primitiveOnce(name, patch));
  }

  private async primitiveOnce(name: string, patch: (raw: any) => any) {
    const raw = patch(JSON.parse(readFileSync(join(REPO, "config/providers", `${name}.example.json`), "utf8")));
    const port = await freePort();
    const devicePort = await freePort();
    const secret = `c3-${name}-introspect-secret-0123456789`;
    const cfg = parseProviderConfig(
      { ...raw, port, device: { port: devicePort }, dbPath: join(this.dir, `${name}.sqlite`) },
      { [raw.introspectSecretEnv]: secret },
      `${name}.example.json`,
    );
    const { facilitator, chain } = mockNetwork(this.clock);
    const inst = createProviderInstance(cfg, {
      facilitator,
      chain,
      clock: this.clock.now,
      log: this.logger,
      settlementMode: "mock",
      chainConfirm: { attempts: 2, delayMs: 0 },
      reconcileGraceSec: 30,
    });
    this.closers.push(() => inst.db.close());
    const ops: { resourceId: string; rentalId: string; op: string }[] = [];
    const server = new Endpoint(port, (req) => inst.app.fetch(req));
    const device = createDeviceApp({
      rentalServerUrl: `http://127.0.0.1:${port}`,
      introspectSecret: secret,
      devices: deviceSpecsOf(cfg),
      log: (e, f) => {
        if (e === "device.operation") ops.push({ resourceId: f.resourceId as string, rentalId: f.rentalId as string, op: f.op as string });
      },
    });
    const deviceEp = new Endpoint(devicePort, (req) => device.fetch(req));
    this.endpoints.push(server, deviceEp);
    await server.start();
    await deviceEp.start();
    return {
      name,
      cfg,
      inst,
      facilitator,
      chain,
      ops,
      url: server.url,
      deviceUrl: deviceEp.url,
      resourceId: cfg.catalog[0].resourceId,
      /** Provider goes down: every connection is cut and new ones are refused. */
      down: () => server.stop(),
      up: () => server.start(),
      view: async (rentalId: string, renterKey: string) =>
        (await fetch(`${server.url}/rentals/${rentalId}`, { headers: { "X-Renter-Key": renterKey } })).json() as Promise<any>,
    };
  }

  /**
   * A Composite Provider from config/composites/<example>.example.json, with every component
   * mapped (by role) onto the given providers (primitives or other composites).
   */
  composite(...args: Parameters<World["compositeOnce"]>) {
    return retryOnAddrInUse(() => this.compositeOnce(...args));
  }

  private async compositeOnce(
    example: string,
    components: Record<string, { url: string; deviceUrl: string }>,
    opts: {
      refunds?: RefundSettlement;
      faults?: CompositeDeps["faults"];
      /** Wraps the composite's outbound fetch (to component providers) for fault injection. */
      fetchImpl?: CompositeDeps["fetchImpl"];
      resourceOverrides?: Record<string, unknown>;
      patch?: (raw: any) => any;
    } = {},
  ) {
    const raw = (opts.patch ?? ((r) => r))(JSON.parse(readFileSync(join(REPO, "config/composites", `${example}.example.json`), "utf8")));
    const port = await freePort();
    const secret = `c3-${example}-introspect-secret-0123456789`;
    const cfgRaw = {
      ...raw,
      publicUrl: `http://127.0.0.1:${port}`,
      port,
      dbPath: join(this.dir, `${raw.providerId}-${++this.seq}.sqlite`),
      resources: raw.resources.map((r: any) => ({
        ...r,
        ...opts.resourceOverrides,
        components: r.components.map((c: any) => ({ ...c, providerUrl: components[c.role].url, accessUrl: components[c.role].deviceUrl })),
      })),
    };
    const cfg = parseCompositeConfig(cfgRaw, { [raw.introspectSecretEnv]: secret }, `${example}.example.json`);
    const { facilitator, chain } = mockNetwork(this.clock);
    const build = (faults?: CompositeDeps["faults"], c = cfg) =>
      createCompositeProvider(c, {
        facilitator,
        chain,
        clock: this.clock.now,
        log: this.logger,
        chainConfirm: { attempts: 2, delayMs: 0 },
        reconcileGraceSec: 30,
        algodUrl: this.algod.url,
        refunds: opts.refunds,
        fetchImpl: opts.fetchImpl,
        faults,
      });
    const holder = { provider: await build(opts.faults) };
    const server = new Endpoint(port, (req) => holder.provider.app.fetch(req));
    this.endpoints.push(server);
    this.closers.push(() => {
      try {
        holder.provider.close();
      } catch {}
    });
    await server.start();
    const world = this;
    return {
      cfg,
      facilitator,
      chain,
      url: server.url,
      deviceUrl: server.url, // the composite's access gateway has the device endpoint shape
      resourceId: cfg.resources[0].resourceId,
      get p() {
        return holder.provider;
      },
      down: () => server.stop(),
      up: () => server.start(),
      /**
       * Simulated crash + restart: the process state is lost, the DB files are kept. With
       * `resourceOverrides` the provider comes back with a CHANGED configuration (e.g. a new price,
       * hence a new manifest) on the same URL, payTo and DB.
       */
      async restart(restartOpts: { resourceOverrides?: Record<string, unknown> } = {}) {
        await server.stop();
        holder.provider.close();
        const c = restartOpts.resourceOverrides
          ? parseCompositeConfig(
              { ...cfgRaw, resources: cfgRaw.resources.map((r: any) => ({ ...r, ...restartOpts.resourceOverrides })) },
              { [raw.introspectSecretEnv]: secret },
              `${example}.example.json`,
            )
          : cfg;
        holder.provider = await build(undefined, c);
        await server.start();
        return holder.provider;
      },
      /** Customer: reserve the composite through the ordinary protocol. */
      async reserve(who = newKey(), renterKey = newRenterKey(), idempotencyKey = `c3-${Math.random()}`) {
        const res = await fetch(
          `${server.url}/rentals`,
          json(
            { resourceId: cfg.resources[0].resourceId, durationSec: cfg.resources[0].durationSec, payer: who.address, idempotencyKey },
            { "X-Renter-Key": renterKey, "X-Agent-Ref": "customer-agent" },
          ),
        );
        return { res, body: (await res.json()) as any, who, renterKey, key: { "X-Renter-Key": renterKey }, idempotencyKey };
      },
      async activate(rentalId: string, renterKey: string, header?: string) {
        const res = await fetch(`${server.url}/rentals/${rentalId}/activate`, {
          method: "POST",
          headers: { "X-Renter-Key": renterKey, ...(header ? { "PAYMENT-SIGNATURE": header } : {}) },
        });
        return { res, body: (await res.json()) as any };
      },
      /** reserve → 402 → sign (mock) → pay. Returns everything a test needs. */
      async rent() {
        const r = await this.reserve();
        if (r.res.status !== 201) return { ...r, r402: null, signed: null, act: null };
        const r402 = await fetch(`${server.url}/rentals/${r.body.rentalId}/activate`, { method: "POST", headers: r.key });
        const signed = await signFor(r402, r.who.keyB64, world.algod.url);
        const act = await this.activate(r.body.rentalId, r.renterKey, signed.header);
        return { ...r, r402, signed, act };
      },
      operate: async (token: string, operation: string) => {
        const res = await fetch(`${server.url}/device/${cfg.resources[0].resourceId}/operations`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ operation }),
        });
        return { status: res.status, body: (await res.json()) as any };
      },
      view: async (rentalId: string, renterKey: string) =>
        (await fetch(`${server.url}/rentals/${rentalId}`, { headers: { "X-Renter-Key": renterKey } })).json() as Promise<any>,
      release: async (rentalId: string, renterKey: string) => {
        const res = await fetch(`${server.url}/rentals/${rentalId}/release`, { method: "POST", headers: { "X-Renter-Key": renterKey } });
        return { status: res.status, body: (await res.json()) as any };
      },
    };
  }
}

/** Mock write-ahead refund settlement (prepare → persist → send) whose evidence the test controls. */
export class MockRefunds implements RefundSettlement {
  readonly mode = "mock" as const;
  /** Every refund txId ever PREPARED (signed). One per rental is the invariant. */
  prepared: string[] = [];
  /** Every send call (resends of the same intent included). */
  sends: string[] = [];
  /** Distinct txIds that were sent at least once. */
  get submitted(): string[] {
    return [...new Set(this.sends)];
  }
  evidence: "confirmed" | "unknown" = "unknown";
  sendResult: "sent" | "unknown" = "sent";
  private n = 0;
  async prepare(o: { rentalId: string }) {
    const txId = `MOCK-REFUND-${o.rentalId}-${++this.n}`;
    this.prepared.push(txId);
    return { txId, payload: `signed:${txId}` };
  }
  async send(i: { txId: string; payload: string }) {
    this.sends.push(i.txId);
    return this.sendResult;
  }
  async submit(): Promise<{ txId: string } | null> {
    throw new Error("write-ahead settlement: submit must not be called");
  }
  async verify() {
    return this.evidence;
  }
}

/** Legacy one-step refund settlement (submit only), to test the submit_started marker. */
export class LegacyRefunds implements RefundSettlement {
  readonly mode = "mock" as const;
  submitted: string[] = [];
  async submit(o: { rentalId: string }) {
    const txId = `LEGACY-REFUND-${o.rentalId}-${this.submitted.length + 1}`;
    this.submitted.push(txId);
    return { txId };
  }
  async verify() {
    return "unknown" as const;
  }
}
