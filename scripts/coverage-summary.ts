// Summarises the lcov report written by `npm run test:coverage` (Node's built-in test coverage).
// No external service: it writes coverage/coverage-summary.json, a shields.io endpoint file
// (coverage/badge.json, published by CI to the `badges` branch on main) and a Markdown table that
// goes to stdout and, in GitHub Actions, to the job summary.
//
// Usage: node --import tsx scripts/coverage-summary.ts [coverage/lcov.info]
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Counts {
  linesFound: number;
  linesHit: number;
  branchesFound: number;
  branchesHit: number;
  functionsFound: number;
  functionsHit: number;
  files: number;
}

const empty = (): Counts => ({
  linesFound: 0,
  linesHit: 0,
  branchesFound: 0,
  branchesHit: 0,
  functionsFound: 0,
  functionsHit: 0,
  files: 0,
});

function parseLcov(text: string): Map<string, Counts> {
  const byFile = new Map<string, Counts>();
  let current: Counts | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const sep = line.indexOf(":");
    const key = sep === -1 ? line : line.slice(0, sep);
    const value = sep === -1 ? "" : line.slice(sep + 1);
    if (key === "SF") {
      current = empty();
      current.files = 1;
      byFile.set(value, current);
    } else if (key === "end_of_record") {
      current = undefined;
    } else if (current) {
      const n = Number(value);
      if (key === "LF") current.linesFound = n;
      else if (key === "LH") current.linesHit = n;
      else if (key === "BRF") current.branchesFound = n;
      else if (key === "BRH") current.branchesHit = n;
      else if (key === "FNF") current.functionsFound = n;
      else if (key === "FNH") current.functionsHit = n;
    }
  }
  return byFile;
}

function add(into: Counts, c: Counts): void {
  into.linesFound += c.linesFound;
  into.linesHit += c.linesHit;
  into.branchesFound += c.branchesFound;
  into.branchesHit += c.branchesHit;
  into.functionsFound += c.functionsFound;
  into.functionsHit += c.functionsHit;
  into.files += c.files;
}

const pct = (hit: number, found: number): number => (found === 0 ? 100 : Math.floor((hit / found) * 1000) / 10);

// packages/rental-domain/src/x.ts -> packages/rental-domain
const workspaceOf = (file: string): string => file.replace(/\\/g, "/").split("/").slice(0, 2).join("/");

function badgeColor(linePct: number): string {
  if (linePct >= 90) return "brightgreen";
  if (linePct >= 80) return "green";
  if (linePct >= 70) return "yellowgreen";
  if (linePct >= 60) return "yellow";
  if (linePct >= 50) return "orange";
  return "red";
}

function main(): void {
  const lcovPath = process.argv[2] ?? "coverage/lcov.info";
  const outDir = dirname(lcovPath);
  const byFile = parseLcov(readFileSync(lcovPath, "utf8"));
  if (byFile.size === 0) throw new Error(`no SF records in ${lcovPath}`);

  const total = empty();
  const byWorkspace = new Map<string, Counts>();
  for (const [file, c] of byFile) {
    add(total, c);
    const ws = workspaceOf(file);
    if (!byWorkspace.has(ws)) byWorkspace.set(ws, empty());
    add(byWorkspace.get(ws)!, c);
  }

  const linePct = pct(total.linesHit, total.linesFound);
  const summary = {
    lines: linePct,
    branches: pct(total.branchesHit, total.branchesFound),
    functions: pct(total.functionsHit, total.functionsFound),
    files: total.files,
    workspaces: Object.fromEntries(
      [...byWorkspace].map(([ws, c]) => [ws, { lines: pct(c.linesHit, c.linesFound), files: c.files }] as const),
    ),
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "coverage-summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(
    join(outDir, "badge.json"),
    `${JSON.stringify({ schemaVersion: 1, label: "coverage", message: `${linePct}%`, color: badgeColor(linePct) })}\n`,
  );

  const rows = [...byWorkspace]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([ws, c]) =>
        `| \`${ws}\` | ${c.files} | ${pct(c.linesHit, c.linesFound)}% | ${pct(c.branchesHit, c.branchesFound)}% | ${pct(c.functionsHit, c.functionsFound)}% |`,
    );
  const md = [
    "## Test coverage (Node built-in, `src/` files loaded by the tests)",
    "",
    "| Workspace | Files | Lines | Branches | Functions |",
    "|---|---:|---:|---:|---:|",
    ...rows,
    `| **Total** | ${total.files} | **${summary.lines}%** | ${summary.branches}% | ${summary.functions}% |`,
    "",
  ].join("\n");
  process.stdout.write(`${md}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

main();
