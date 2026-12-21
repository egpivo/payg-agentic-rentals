// Task 010.2 review (P1, P2): what the OS says about a running process. These checks never degrade
// to "unverified": if no method works on this host, they THROW, so the test or the demo gate fails.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";

export class InspectUnavailable extends Error {}

export type ListenerMethod = "lsof" | "ss" | "procfs";

/** /proc/net/tcp{,6} address "0100007F:1F90" → "127.0.0.1:8080" (IPv6 rendered as hex groups). */
function procAddr(hex: string, v6: boolean): string {
  const [a, p] = hex.split(":");
  const port = Number.parseInt(p, 16);
  if (!v6) {
    const b = a
      .match(/../g)!
      .map((x) => Number.parseInt(x, 16))
      .reverse();
    return `${b.join(".")}:${port}`;
  }
  // 4 little-endian 32-bit words
  const words = a.match(/.{8}/g)!.map((w) => w.match(/../g)!.reverse().join(""));
  const full = words.join("");
  if (full === "00000000000000000000000000000001") return `[::1]:${port}`;
  if (full === "00000000000000000000000000000000") return `[::]:${port}`;
  if (full.startsWith("00000000000000000000ffff")) {
    const v4 = full
      .slice(24)
      .match(/../g)!
      .map((x) => Number.parseInt(x, 16));
    return `${v4.join(".")}:${port}`;
  }
  return `[${full.match(/.{4}/g)!.join(":")}]:${port}`;
}

function procListeners(pid: number): string[] | null {
  if (!existsSync(`/proc/${pid}/fd`) || !existsSync("/proc/net/tcp")) return null;
  const inodes = new Set<string>();
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
      if (m) inodes.add(m[1]);
    } catch {}
  }
  const out: string[] = [];
  for (const [file, v6] of [
    ["/proc/net/tcp", false],
    ["/proc/net/tcp6", true],
  ] as const) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== "0A") continue; // 0A = LISTEN
      if (inodes.has(f[9])) out.push(procAddr(f[1], v6));
    }
  }
  return out;
}

/** Listening TCP sockets of a pid per the OS: lsof, else ss, else /proc. Throws if none works. */
export function osListeners(pid: number): { method: ListenerMethod; listening: string[] } {
  const l = spawnSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  if (!l.error && (l.status === 0 || l.status === 1))
    return {
      method: "lsof",
      listening: l.stdout
        .split("\n")
        .filter((x) => x.startsWith("n"))
        .map((x) => x.slice(1)),
    };
  const s = spawnSync("ss", ["-Hltnp"], { encoding: "utf8" });
  if (!s.error && s.status === 0)
    return {
      method: "ss",
      listening: s.stdout
        .split("\n")
        .filter((x) => x.includes(`pid=${pid},`))
        .map((x) => x.trim().split(/\s+/)[3]),
    };
  const p = procListeners(pid);
  if (p !== null) return { method: "procfs", listening: p };
  throw new InspectUnavailable(`cannot verify listening sockets of pid ${pid}: no lsof, ss or /proc on this host`);
}

/**
 * The environment a running process actually holds, as NAME=VALUE strings. Linux: /proc/<pid>/environ.
 * macOS: `ps eww` (the env is appended to the command line). Throws if neither works.
 */
export function osEnvironment(pid: number): { method: "procfs" | "ps"; raw: string } {
  if (existsSync(`/proc/${pid}/environ`))
    return { method: "procfs", raw: readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").join("\n") };
  const r = spawnSync("ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  if (!r.error && r.status === 0 && r.stdout.trim()) return { method: "ps", raw: r.stdout };
  throw new InspectUnavailable(`cannot read the environment of pid ${pid}: no /proc and no ps`);
}
