// Task 011 Phase 1C gate C6a: install the plugin with the real `claude` and `codex` CLIs into an
// empty HOME, exactly as the README says, then start PAYG and run the MCP server from the copies
// each client installed into its own plugin cache (not from this repository's folder).
// Needs both CLIs on PATH; installing from a local marketplace needs no account and no network.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch, PLUGIN_ROOT } from "./integration-check.ts";
import { startPayg } from "./payg.ts";
import { ROOT } from "./topology.ts";

export const cliAvailable = (cli: string) => spawnSync(cli, ["--version"], { stdio: "ignore" }).status === 0;

export async function runCleanInstallCheck() {
  const oldHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), "payg-c6-home-"));
  chmodSync(home, 0o700);
  const env = { PATH: process.env.PATH ?? "", HOME: home, CODEX_HOME: join(home, ".codex") };
  mkdirSync(env.CODEX_HOME, { mode: 0o700 });
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { env, encoding: "utf8", timeout: 60_000 });
  const steps: string[] = [];
  process.env.HOME = home;
  const payg = { stop: async () => {} };
  try {
    for (const [cmd, args] of [
      ["claude", ["plugin", "marketplace", "add", ROOT]],
      ["claude", ["plugin", "install", "payg-rentals@payg-local"]],
      ["codex", ["plugin", "marketplace", "add", ROOT]],
      ["codex", ["plugin", "add", "payg-rentals@payg-local"]],
    ] as [string, string[]][]) {
      run(cmd, args);
      steps.push(`${cmd} ${args.join(" ").replace(ROOT, "<repo>")}`);
    }
    const version = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".claude-plugin/plugin.json"), "utf8")).version as string;
    const installed = {
      "claude-code": join(home, ".claude/plugins/cache/payg-local/payg-rentals", version),
      codex: join(home, ".codex/plugins/cache/payg-local/payg-rentals", version),
    } as const;
    for (const dir of Object.values(installed)) {
      assert.ok(existsSync(join(dir, "bin/payg.mjs")), `installed copy at ${dir}`);
      assert.ok(existsSync(join(dir, "skills/payg-rentals/SKILL.md")), "skill installed");
    }
    assert.match(run("claude", ["plugin", "list"]), /payg-rentals@payg-local[\s\S]*enabled/);

    const p = await startPayg({ dashboardPort: 0 });
    payg.stop = p.stop;
    const results: Record<string, { tools: number; listRentals: boolean; mode: string }> = {};
    for (const kind of ["claude-code", "codex"] as const) {
      const s = await launch(kind, home, undefined, installed[kind]);
      const r = (await s.client.callTool({ name: "list_rentals", arguments: {} })) as any;
      const env2 = JSON.parse(r.content[0].text);
      results[kind] = { tools: s.tools.length, listRentals: env2.ok, mode: env2.mode };
      await s.close();
    }
    assert.deepEqual(results, {
      "claude-code": { tools: 11, listRentals: true, mode: "MOCK" },
      codex: { tools: 11, listRentals: true, mode: "MOCK" },
    });
    return { steps, results };
  } finally {
    await payg.stop().catch(() => {});
    process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
}
