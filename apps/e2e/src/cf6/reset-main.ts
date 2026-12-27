// `npm run payg:reset -- --confirm-reset-mock-demo [--purge]` (Task 015 CF-6a): the explicit,
// safe demo reset (owner decision A-2).
//
// Default (archive): moves <runtime>/state to <runtime>/archive/<timestamp>/state. The next
// `payg:serve` starts a fresh, empty MOCK demo (new renter identities, no rentals). Nothing is
// deleted, so a reset can be undone by stopping the runtime and moving the directory back.
// --purge: deletes <runtime>/state and <runtime>/archive instead (MOCK data only).
// Logs are kept; one line is appended to logs/reset.log.
//
// Refuses (exit 3, nothing changed) unless ALL of these hold:
//   - the confirmation flag is given;
//   - PAYG_RUNTIME_DIR is absolute, exists, is a real directory (not a symlink) owned by this user,
//     carries the .payg-runtime marker written by payg:serve, and does not overlap the checkout,
//     / or the home directory;
//   - no payg:serve holds the runtime lock, and no fixed port of the runtime is in use.
// Profiles in ~/.payg/profiles that point into this runtime directory are removed.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { ROOT } from "../topology.ts";
import { emit, planFromEnv } from "./cli.ts";
import { MARKER } from "./plan.ts";
import { liveLock } from "./preflight.ts";

const args = process.argv.slice(2);
const refuse = (code: string, detail: string): never => {
  emit("payg.reset", { ok: false, mode: "MOCK", refusals: [{ code, detail }] });
  process.exit(3);
};
for (const a of args) if (a !== "--confirm-reset-mock-demo" && a !== "--purge") refuse("CF6_RESET_USAGE", `unknown argument ${a}`);
if (!args.includes("--confirm-reset-mock-demo"))
  refuse(
    "CF6_RESET_NOT_CONFIRMED",
    "pass --confirm-reset-mock-demo to reset the MOCK demo state (add --purge to delete instead of archive)",
  );
const purge = args.includes("--purge");

const plan = planFromEnv("payg.reset");
const d = plan.runtimeDir;
const overlaps = (a: string, b: string) => {
  const r = relative(b, a);
  return r === "" || (!r.startsWith("..") && !r.startsWith(sep));
};
if (!existsSync(d)) refuse("CF6_DATA_DIR_UNSAFE", "runtime directory does not exist");
const st = lstatSync(d);
if (st.isSymbolicLink() || !st.isDirectory()) refuse("CF6_DATA_DIR_UNSAFE", "runtime directory is a symlink or not a directory");
if (typeof process.getuid === "function" && st.uid !== process.getuid())
  refuse("CF6_DATA_DIR_UNSAFE", "runtime directory is not owned by this user");
/** realpath, or the path itself when it does not exist (a missing HOME must not crash the checks). */
const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const real = realpathSync(d);
if (real === "/" || real === realOr(homedir())) refuse("CF6_DATA_DIR_UNSAFE", "refusing to reset / or the home directory");
if (overlaps(real, realpathSync(ROOT)) || overlaps(realpathSync(ROOT), real))
  refuse("CF6_DATA_DIR_UNSAFE", "runtime directory overlaps the checkout");
try {
  const m = JSON.parse(readFileSync(join(d, MARKER), "utf8"));
  if (m?.kind !== "payg-cf6-runtime") throw new Error("wrong marker");
} catch {
  refuse("CF6_DATA_DIR_UNSAFE", `no valid ${MARKER} marker: not a PAYG runtime directory`);
}
const lock = liveLock(plan);
if (lock) refuse("CF6_ALREADY_RUNNING", `payg:serve pid ${lock.pid} is running; stop it first`);
for (const { role, port } of plan.ports) {
  const free = await new Promise<boolean>((r) => {
    const s = createServer();
    s.once("error", () => r(false));
    s.listen(port, "127.0.0.1", () => s.close(() => r(true)));
  });
  if (!free) refuse("CF6_PORT_IN_USE", `127.0.0.1:${port} (${role}) is in use; stop the runtime first`);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
let archivedTo: string | null = null;
if (purge) {
  rmSync(plan.stateDir, { recursive: true, force: true });
  rmSync(plan.archiveDir, { recursive: true, force: true });
} else if (existsSync(plan.stateDir)) {
  archivedTo = join(plan.archiveDir, stamp);
  mkdirSync(archivedTo, { recursive: true, mode: 0o700 });
  renameSync(plan.stateDir, join(archivedTo, "state"));
}
const removedProfiles: string[] = [];
if (existsSync(plan.profileDir))
  for (const n of readdirSync(plan.profileDir).filter((f) => f.endsWith(".json"))) {
    try {
      const p = JSON.parse(readFileSync(join(plan.profileDir, n), "utf8"));
      if (typeof p.home === "string" && p.home.startsWith(`${d}${sep}`)) {
        rmSync(join(plan.profileDir, n), { force: true });
        removedProfiles.push(n);
      }
    } catch {
      /* not ours */
    }
  }
mkdirSync(plan.logsDir, { recursive: true, mode: 0o700 });
const result = { ok: true, mode: "MOCK", runtimeDir: d, action: purge ? "purged" : "archived", archivedTo, removedProfiles };
appendFileSync(join(plan.logsDir, "reset.log"), `${JSON.stringify({ t: new Date().toISOString(), event: "payg.reset", ...result })}\n`, {
  mode: 0o600,
});
emit("payg.reset", result);
