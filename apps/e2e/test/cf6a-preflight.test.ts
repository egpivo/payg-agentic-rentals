// Task 015 CF-6a: the MOCK preflight refuses every live capability (docs/operations/cf6-tunnel-deployment-plan.md §9.2).
// Each refusal is proven on its own against a clean baseline that passes. Local only, no network.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { GATE_E1_ACK } from "@payg/rental-domain";
import {
  buildPlan,
  DEPLOY_CONFIG,
  INGRESS_DASHBOARD_PORT,
  loadRuntimeConfig,
  RuntimeConfigError,
  type RuntimePlan,
} from "../src/cf6/plan.ts";
import { LIVE_VARS, postCheck, preflight, preflightSync, refusalExitCode } from "../src/cf6/preflight.ts";
import { freePort, NODE_ARGS, ROOT } from "../src/topology.ts";

const base = mkdtempSync(join(tmpdir(), "payg-cf6a-pre-"));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;

/** A fresh temp HOME + runtime dir and the plan for them (deployment config unless `config` is given). */
function fixture(config = loadRuntimeConfig()) {
  const d = join(base, String(n++));
  const home = join(d, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const runtimeDir = join(d, "runtime");
  return { home, runtimeDir, plan: buildPlan({ config, runtimeDir, home, path: "/usr/bin:/bin" }) };
}
/** The minimal service environment (what the systemd unit / supervisor passes). */
const cleanEnv = (f: { home: string; runtimeDir: string }) => ({ PATH: "/usr/bin:/bin", HOME: f.home, PAYG_RUNTIME_DIR: f.runtimeDir });
const codes = (plan: RuntimePlan, env: NodeJS.ProcessEnv, home: string) => preflightSync(plan, env, { home }).refusals.map((r) => r.code);
const refusedWith = (plan: RuntimePlan, env: NodeJS.ProcessEnv, home: string, code: string) => {
  const r = preflightSync(plan, env, { home });
  assert.equal(r.ok, false, `expected ${code}`);
  assert.ok(
    r.refusals.some((x) => x.code === code),
    `expected ${code}, got ${JSON.stringify(r.refusals)}`,
  );
  return r;
};
const clone = (p: RuntimePlan): RuntimePlan => structuredClone(p);

test("CF-6a preflight: the clean service environment passes every check (deployment config)", () => {
  const f = fixture();
  const r = preflightSync(f.plan, cleanEnv(f), { home: f.home });
  assert.deepEqual(r.refusals, []);
  assert.equal(r.ok, true);
  assert.equal(r.config, "deployment");
  assert.ok(r.checks.length >= 9 && r.checks.every((c) => c.ok));
});

test("CF-6a preflight: the shipped runtime config is MOCK, loopback and puts the dashboard on the ingress port 8790", () => {
  const c = loadRuntimeConfig(DEPLOY_CONFIG);
  assert.equal(c.mode, "mock");
  assert.equal(c.ports.dashboard, INGRESS_DASHBOARD_PORT);
  const f = fixture(c);
  assert.equal(f.plan.dashboard.host, "127.0.0.1");
  assert.ok(f.plan.ports.every((p) => p.port >= 1024));
  assert.equal(new Set(f.plan.ports.map((p) => p.port)).size, f.plan.ports.length);
  // Every planned URL is loopback; every child env is MOCK; nothing secret is in the plan.
  const text = JSON.stringify(f.plan);
  assert.ok(!/https:\/\//.test(text));
  assert.ok(!/INTROSPECT_SECRET"\s*:/.test(text), "no introspection secret in the plan");
  for (const p of f.plan.profiles) assert.equal(p.mcpEnv.PAYG_PAYMENT_MODE, "mock");
  assert.equal(f.plan.dashboard.env.PAYG_PAYMENT_MODE, "mock");
  assert.equal(f.plan.facilitator.env.MOCK_FACILITATOR_RESTORE, "1");
});

test("CF-6a preflight: every live/TestNet setting in the environment is refused (CF6_LIVE_SETTING_PRESENT)", () => {
  const f = fixture();
  for (const k of LIVE_VARS)
    refusedWith(f.plan, { ...cleanEnv(f), [k]: k.endsWith("_URL") ? "http://127.0.0.1:1" : "x" }, f.home, "CF6_LIVE_SETTING_PRESENT");
  refusedWith(f.plan, { ...cleanEnv(f), PAYG_PAYMENT_MODE: "live" }, f.home, "CF6_LIVE_SETTING_PRESENT");
  refusedWith(f.plan, { ...cleanEnv(f), PAYG_PAYMENT_MODE: "testnet" }, f.home, "CF6_LIVE_SETTING_PRESENT");
  refusedWith(f.plan, { ...cleanEnv(f), SOME_UNRELATED_NAME: GATE_E1_ACK }, f.home, "CF6_LIVE_SETTING_PRESENT");
  // PAYG_PAYMENT_MODE=mock is the one allowed value.
  assert.deepEqual(codes(f.plan, { ...cleanEnv(f), PAYG_PAYMENT_MODE: "mock" }, f.home), []);
  // The runtime config itself cannot select another mode.
  const cfgFile = join(base, "live-runtime.json");
  writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(readFileSync(DEPLOY_CONFIG, "utf8")), mode: "testnet" }));
  assert.throws(
    () => loadRuntimeConfig(cfgFile),
    (e: unknown) => e instanceof RuntimeConfigError && e.code === "CF6_LIVE_SETTING_PRESENT",
  );
});

test("CF-6a preflight: real settlement / indexer endpoints are refused (CF6_LIVE_ENDPOINT_PRESENT)", () => {
  const f = fixture();
  for (const env of [
    { X402_FACILITATOR: "https://x402.example.org/facilitator" },
    { PAYG_PROVIDER_URL: "https://payg.egpivo.dev" },
    { ANY_NAME: "https://testnet-api.algonode.cloud" },
    { ANY_NAME: "https://mainnet-idx.4160.nodely.dev" },
    { ALGORAND_NODE: "http://10.0.0.5:4001" },
    { MOCK_INDEXER: "wss://indexer.example.net" },
  ])
    refusedWith(f.plan, { ...cleanEnv(f), ...env }, f.home, "CF6_LIVE_ENDPOINT_PRESENT");
  // A loopback URL in a PAYG variable is not an endpoint refusal.
  assert.ok(!codes(f.plan, { ...cleanEnv(f), PAYG_PROVIDER_URL: "http://127.0.0.1:8812" }, f.home).includes("CF6_LIVE_ENDPOINT_PRESENT"));
});

test("CF-6a preflight: a real signer is refused (CF6_SIGNER_NOT_MOCK)", () => {
  const f = fixture();
  for (const k of ["ALGORAND_MNEMONIC", "PAYER_SEED", "PAYG_PRIVATE_KEY", "SIGNER_URL", "KMD_TOKEN", "ALGOD_TOKEN", "WALLET_PASSPHRASE"])
    refusedWith(f.plan, { ...cleanEnv(f), [k]: "value" }, f.home, "CF6_SIGNER_NOT_MOCK");
  // An MCP profile environment that would select the live (keystore) signer, even with the real ack.
  const live = clone(f.plan);
  Object.assign(live.profiles[0].mcpEnv, {
    PAYG_PAYMENT_MODE: "live",
    PAYG_LIVE_ACK: GATE_E1_ACK,
    PAYG_ALGOD_URL: "https://algod.example.org",
    PAYG_INDEXER_URL: "https://indexer.example.org",
    PAYG_KEYSTORE: "/tmp/never.keystore",
    PAYG_PAYER_ADDRESS: "UGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ2CHYY6Q",
    PAYG_UNLOCK_FD: "3",
  });
  const r = refusedWith(live, cleanEnv(f), f.home, "CF6_SIGNER_NOT_MOCK");
  assert.ok(r.refusals.some((x) => /resolves to payment mode live/.test(x.detail)));
  // A live mode without the ack is refused by rental-mcp itself, and so by the preflight.
  const noAck = clone(f.plan);
  noAck.dashboard.env.PAYG_PAYMENT_MODE = "live";
  refusedWith(noAck, cleanEnv(f), f.home, "CF6_SIGNER_NOT_MOCK");
  // A composite whose settlement (its payer) is not mock.
  const comp = clone(f.plan);
  comp.composites[0].config.settlement = { mode: "testnet" };
  refusedWith(comp, cleanEnv(f), f.home, "CF6_SIGNER_NOT_MOCK");
});

test("CF-6a preflight: a provider or composite not settling on the planned mock facilitator is refused (CF6_SETTLEMENT_NOT_MOCK)", () => {
  const f = fixture();
  const testnet = clone(f.plan);
  Object.assign(testnet.providersUp.env, {
    PROVIDER_LIVE_SETTLEMENT: "testnet",
    PROVIDER_LIVE_ACK: GATE_E1_ACK,
    FACILITATOR_URL: "https://facilitator.example.org",
    ALGOD_URL: "https://algod.example.org",
    INDEXER_URL: "https://indexer.example.org",
  });
  const r = refusedWith(testnet, cleanEnv(f), f.home, "CF6_SETTLEMENT_NOT_MOCK");
  assert.ok(r.refusals.some((x) => /resolves to testnet settlement/.test(x.detail)));
  const mainnet = clone(f.plan);
  mainnet.providersUp.env.PROVIDER_LIVE_SETTLEMENT = "mainnet";
  refusedWith(mainnet, cleanEnv(f), f.home, "CF6_SETTLEMENT_NOT_MOCK");
  const otherFac = clone(f.plan);
  otherFac.composites[1].proc.env.INDEXER_URL = "http://127.0.0.1:1";
  refusedWith(otherFac, cleanEnv(f), f.home, "CF6_SETTLEMENT_NOT_MOCK");
  const remote = clone(f.plan);
  remote.composites[0].proc.env.FACILITATOR_URL = "https://facilitator.example.org";
  refusedWith(remote, cleanEnv(f), f.home, "CF6_SETTLEMENT_NOT_MOCK");
  const lan = clone(f.plan);
  lan.providersUp.env.BIND_HOST = "0.0.0.0";
  refusedWith(lan, cleanEnv(f), f.home, "CF6_SETTLEMENT_NOT_MOCK");
  const hold = clone(f.plan);
  hold.facilitator.env.MOCK_FACILITATOR_HOLD_SETTLE = "1";
  refusedWith(hold, cleanEnv(f), f.home, "CF6_SETTLEMENT_NOT_MOCK");
});

test("CF-6a preflight: a non-mock or unreviewed provider configuration is refused (CF6_PROVIDER_NOT_MOCK)", () => {
  const f = fixture();
  const unreviewed = clone(f.plan);
  unreviewed.primitives[0].source = "config/providers/venue.json";
  refusedWith(unreviewed, cleanEnv(f), f.home, "CF6_PROVIDER_NOT_MOCK");
  const outside = clone(f.plan);
  outside.composites[0].source = "/etc/payg/composite.json";
  refusedWith(outside, cleanEnv(f), f.home, "CF6_PROVIDER_NOT_MOCK");
  const remoteDevice = clone(f.plan);
  remoteDevice.primitives[1].config.device.rentalServerUrl = "https://provider.example.org";
  refusedWith(remoteDevice, cleanEnv(f), f.home, "CF6_PROVIDER_NOT_MOCK");
  const lanComponent = clone(f.plan);
  lanComponent.composites[1].config.resources[0].components[0].providerUrl = "http://192.168.1.10:8442";
  refusedWith(lanComponent, cleanEnv(f), f.home, "CF6_PROVIDER_NOT_MOCK");
  const foreignComponent = clone(f.plan);
  foreignComponent.composites[1].config.resources[0].components[0].accessUrl = "http://127.0.0.1:1";
  refusedWith(foreignComponent, cleanEnv(f), f.home, "CF6_PROVIDER_NOT_MOCK");
  const extraField = clone(f.plan);
  extraField.primitives[2].config.liveSettlement = "testnet";
  refusedWith(extraField, cleanEnv(f), f.home, "CF6_PROVIDER_NOT_MOCK");
  const conflict = clone(f.plan);
  conflict.primitives[3].config.payTo = conflict.primitives[0].config.payTo;
  conflict.primitives[3].config.providerId = conflict.primitives[0].config.providerId;
  refusedWith(conflict, cleanEnv(f), f.home, "CF6_PROVIDER_NOT_MOCK");
  const topo = clone(f.plan);
  topo.config.topology = "deploy/live-topology.json";
  refusedWith(topo, cleanEnv(f), f.home, "CF6_PROVIDER_NOT_MOCK");
  // A profile left behind by something else that is not MOCK.
  const g = fixture();
  mkdirSync(g.plan.profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(g.plan.profileDir, "demo.json"), JSON.stringify({ version: 1, name: "demo", mode: "live" }));
  refusedWith(g.plan, cleanEnv(g), g.home, "CF6_LIVE_SETTING_PRESENT");
});

test("CF-6a preflight: a keystore in the runtime directory, the profiles or the MCP homes is refused (CF6_KEYSTORE_PRESENT)", () => {
  const plant = (where: (f: ReturnType<typeof fixture>) => string, name: string, body = "{}") => {
    const f = fixture();
    const d = where(f);
    mkdirSync(d, { recursive: true, mode: 0o700 });
    if (d.startsWith(f.runtimeDir)) {
      writeFileSync(join(f.runtimeDir, ".payg-runtime"), "{}", { mode: 0o600 });
      chmodSync(f.runtimeDir, 0o700);
    }
    writeFileSync(join(d, name), body, { mode: 0o600 });
    refusedWith(f.plan, cleanEnv(f), f.home, "CF6_KEYSTORE_PRESENT");
  };
  const scrypt = JSON.stringify({ version: 1, kdf: { name: "scrypt", N: 131072 }, cipher: "aes-256-gcm", ciphertextB64: "AAAA" });
  plant((f) => f.runtimeDir, "payer.keystore");
  plant((f) => join(f.runtimeDir, "state/customers/demo"), "keystore.json");
  plant((f) => join(f.runtimeDir, "state/customers/readonly"), "wallet.json", scrypt);
  plant((f) => join(f.home, ".payg"), "testnet-keystore.json");
  plant((f) => join(f.home, ".payg-rental"), "operator.json", scrypt);
  plant((f) => join(f.runtimeDir, "archive/2026/state/customers/demo"), "seed.mnemonic", "x");
});

test("CF-6a preflight: an unsafe runtime directory is refused (CF6_DATA_DIR_UNSAFE)", () => {
  // Inside the checkout.
  const f = fixture();
  const inRepo = buildPlan({ runtimeDir: join(ROOT, "data/cf6a-runtime"), home: f.home });
  refusedWith(inRepo, cleanEnv(f), f.home, "CF6_DATA_DIR_UNSAFE");
  // Containing the checkout.
  const parent = buildPlan({ runtimeDir: join(ROOT, ".."), home: f.home });
  refusedWith(parent, cleanEnv(f), f.home, "CF6_DATA_DIR_UNSAFE");
  // The home directory itself.
  refusedWith(buildPlan({ runtimeDir: f.home, home: f.home }), cleanEnv(f), f.home, "CF6_DATA_DIR_UNSAFE");
  // Relative path.
  assert.throws(
    () => buildPlan({ runtimeDir: "relative/dir", home: f.home }),
    (e: unknown) => (e as RuntimeConfigError).code === "CF6_DATA_DIR_UNSAFE",
  );
  // Mode 0755.
  const g = fixture();
  mkdirSync(g.runtimeDir, { mode: 0o755 });
  chmodSync(g.runtimeDir, 0o755);
  refusedWith(g.plan, cleanEnv(g), g.home, "CF6_DATA_DIR_UNSAFE");
  // Not empty and no marker (some other directory).
  const h = fixture();
  mkdirSync(h.runtimeDir, { mode: 0o700 });
  writeFileSync(join(h.runtimeDir, "notes.txt"), "x", { mode: 0o600 });
  refusedWith(h.plan, cleanEnv(h), h.home, "CF6_DATA_DIR_UNSAFE");
  // A group/other-readable file inside.
  const i = fixture();
  mkdirSync(join(i.runtimeDir, "state"), { recursive: true, mode: 0o700 });
  chmodSync(i.runtimeDir, 0o700);
  writeFileSync(join(i.runtimeDir, ".payg-runtime"), "{}", { mode: 0o600 });
  writeFileSync(join(i.runtimeDir, "state/provider.sqlite"), "x", { mode: 0o644 });
  chmodSync(join(i.runtimeDir, "state/provider.sqlite"), 0o644);
  refusedWith(i.plan, cleanEnv(i), i.home, "CF6_DATA_DIR_UNSAFE");
  // A symlink as the runtime directory.
  const j = fixture();
  const target = join(base, `target-${n}`);
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, j.runtimeDir);
  refusedWith(j.plan, cleanEnv(j), j.home, "CF6_DATA_DIR_UNSAFE");
});

test("CF-6a preflight: a dashboard binding other than 127.0.0.1:8790 is refused (CF6_DASHBOARD_BINDING)", () => {
  const f = fixture();
  refusedWith(f.plan, { ...cleanEnv(f), PAYG_DASHBOARD_HOST: "0.0.0.0" }, f.home, "CF6_DASHBOARD_BINDING");
  refusedWith(f.plan, { ...cleanEnv(f), PAYG_DASHBOARD_PORT: "8080" }, f.home, "CF6_DASHBOARD_BINDING");
  const host = clone(f.plan);
  host.dashboard.env.PAYG_DASHBOARD_HOST = "0.0.0.0";
  refusedWith(host, cleanEnv(f), f.home, "CF6_DASHBOARD_BINDING");
  const c = loadRuntimeConfig();
  const moved = fixture({ ...c, ports: { ...c.ports, dashboard: 8791 } });
  refusedWith(moved.plan, cleanEnv(moved), moved.home, "CF6_DASHBOARD_BINDING");
});

test("CF-6a preflight: two services on one port are refused (CF6_PORT_CONFLICT)", () => {
  const c = loadRuntimeConfig();
  const f = fixture({ ...c, ports: { ...c.ports, mockFacilitator: c.ports.composites["media-campaign"] } });
  refusedWith(f.plan, cleanEnv(f), f.home, "CF6_PORT_CONFLICT");
});

test("CF-6a preflight: a fixed port in use is a transient refusal (CF6_PORT_IN_USE, exit 75); safety refusals exit 3", async () => {
  const c = loadRuntimeConfig();
  const port = await freePort();
  const f = fixture({ ...c, file: join(base, "test-config.json"), ports: { ...c.ports, dashboard: port } });
  const s: Server = createServer();
  await new Promise<void>((r) => s.listen(port, "127.0.0.1", () => r()));
  try {
    const r = await preflight(f.plan, cleanEnv(f), { home: f.home });
    assert.ok(r.refusals.some((x) => x.code === "CF6_PORT_IN_USE" && x.detail.includes(String(port))));
    const onlyPorts = { ...r, refusals: r.refusals.filter((x) => x.code === "CF6_PORT_IN_USE") };
    assert.equal(refusalExitCode(onlyPorts), 75);
    assert.equal(refusalExitCode({ ...r, refusals: [...onlyPorts.refusals, { code: "CF6_KEYSTORE_PRESENT", detail: "x" }] }), 3);
  } finally {
    await new Promise<void>((r) => s.close(() => r()));
  }
});

test("CF-6a post-check: only a dashboard answering MOCK passes (CF6_MODE_NOT_MOCK otherwise)", async () => {
  const fake = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  assert.equal((await postCheck("http://127.0.0.1:8790/", fake(200, { ok: true, mode: "MOCK" }))).ok, true);
  for (const [status, body] of [
    [200, { ok: true, mode: "TESTNET" }],
    [200, { ok: true, mode: "LIVE" }],
    [200, { ok: false, mode: "MOCK" }],
    [500, { ok: true, mode: "MOCK" }],
  ] as const) {
    const r = await postCheck("http://127.0.0.1:8790/", fake(status, body));
    assert.equal(r.ok, false);
    assert.equal(r.code, "CF6_MODE_NOT_MOCK");
  }
  const down = await postCheck(`http://127.0.0.1:${await freePort()}/`);
  assert.equal(down.code, "CF6_MODE_NOT_MOCK");
});

test("CF-6a preflight runs before anything starts: a refused payg:serve exits 3, starts no process, writes nothing", async () => {
  const c = JSON.parse(readFileSync(DEPLOY_CONFIG, "utf8"));
  c.ports.dashboard = await freePort();
  const cfgFile = join(base, "serve-refusal.json");
  writeFileSync(cfgFile, JSON.stringify(c));
  const run = (script: string, extra: Record<string, string>, plantKeystore = false) => {
    const f = fixture();
    if (plantKeystore) {
      mkdirSync(join(f.home, ".payg"), { recursive: true, mode: 0o700 });
      writeFileSync(join(f.home, ".payg", "op.keystore"), "{}", { mode: 0o600 });
    }
    const r = spawnSync(script.endsWith(".sh") ? "bash" : process.execPath, script.endsWith(".sh") ? [script] : [...NODE_ARGS, script], {
      cwd: ROOT,
      env: { ...cleanEnv(f), PATH: process.env.PATH ?? "", PAYG_RUNTIME_CONFIG: cfgFile, ...extra },
      encoding: "utf8",
      timeout: 60_000,
    });
    return { ...r, runtimeCreated: existsSync(f.runtimeDir), profiles: existsSync(join(f.home, ".payg/profiles")) };
  };
  const serve = join(ROOT, "apps/e2e/src/cf6/serve-main.ts");
  for (const [extra, plant, code] of [
    [{ PAYG_PAYMENT_MODE: "live" }, false, "CF6_LIVE_SETTING_PRESENT"],
    [{ ALGOD_URL: "https://testnet-api.algonode.cloud" }, false, "CF6_LIVE_ENDPOINT_PRESENT"],
    [{ ALGORAND_MNEMONIC: "abandon abandon" }, false, "CF6_SIGNER_NOT_MOCK"],
    [{}, true, "CF6_KEYSTORE_PRESENT"],
  ] as const) {
    const r = run(serve, extra, plant);
    assert.equal(r.status, 3, `${code}: ${r.stdout}${r.stderr}`);
    const line = JSON.parse(r.stdout.split("\n").find((l) => l.includes('"payg.preflight"')) as string);
    assert.equal(line.ok, false);
    assert.ok(
      line.refusals.some((x: { code: string }) => x.code === code),
      JSON.stringify(line.refusals),
    );
    assert.ok(!r.stdout.includes("payg.start"), "nothing started");
    assert.equal(r.runtimeCreated, false, "runtime directory not created");
    assert.equal(r.profiles, false, "no profile written");
    assert.ok(!JSON.stringify(line).includes("abandon"), "no secret value in the report");
  }
  // The WSL supervisor stops on a safety refusal instead of retrying.
  const sup = run(join(ROOT, "deploy/cf6/payg-supervise.sh"), { PROVIDER_LIVE_SETTLEMENT: "testnet" });
  assert.equal(sup.status, 3, sup.stdout + sup.stderr);
  assert.match(sup.stdout, /"state":"refused"/);
  assert.ok(!sup.stdout.includes("payg:serve pid"), "payg:serve never started");
  // payg:preflight on its own: exit 3 with the code, 0 when clean.
  const pre = run(join(ROOT, "apps/e2e/src/cf6/preflight-main.ts"), { PAYG_KEYSTORE: "/x" });
  assert.equal(pre.status, 3);
  const ok = run(join(ROOT, "apps/e2e/src/cf6/preflight-main.ts"), {});
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(JSON.parse(ok.stdout).ok, true);
});

test("CF-6a preflight: profiles owned by a running PAYG process (e.g. payg:up) are a transient refusal (CF6_ALREADY_RUNNING)", async () => {
  const f = fixture({ ...loadRuntimeConfig(), file: join(base, "owner-test.json") });
  const other = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    mkdirSync(f.plan.profileDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(f.plan.profileDir, "demo.json"), JSON.stringify({ version: 1, name: "demo", mode: "mock", pid: other.pid }), {
      mode: 0o600,
    });
    const r = await preflight(f.plan, cleanEnv(f), { home: f.home });
    assert.ok(
      r.refusals.some((x) => x.code === "CF6_ALREADY_RUNNING" && x.detail.includes(String(other.pid))),
      JSON.stringify(r.refusals),
    );
  } finally {
    other.kill("SIGKILL");
  }
});
