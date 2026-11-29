/**
 * The sandbox report: what runs.jsonl says about cost and correctness, per
 * workload and overall, for the warm (`repeat`) phase and the `first` phase.
 *
 * One comparison is noise: agent runs differ in turns from one run to the
 * next. So paths are compared as pairs inside a round (same task, same phase,
 * minutes apart), and the figure reported is the median of those paired
 * differences with its interquartile range. When that range straddles zero the
 * report says "noise" instead of letting a number stand.
 *
 * A saving that breaks the answer is a failure: any workload where MESH passes
 * less often than direct is flagged, whatever it saved.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { workloadWeights } from "./tasks/index.js";
import { ALL_PATHS, type PathName, type Phase, type Row, type RunRow } from "./types.js";

export type ReportFilter = {
  /** Keep rows whose MESH build or version equals this, or whose build contains it. */
  meshBuild?: string;
  /** Keep rows whose build is exactly this. */
  meshBuildExact?: string;
  /** Keep rows at or after this ISO date or time. */
  since?: string;
};

export function readRows(file: string): Row[] {
  if (!existsSync(file)) return [];
  const rows: Row[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = JSON.parse(line) as Row;
      if (row.kind === "run" || row.kind === "limit") rows.push(row);
    } catch { /* a line cut short by a crash: skip it */ }
  }
  return rows;
}

export function filterRows(rows: Row[], filter: ReportFilter): Row[] {
  let since: number | null = null;
  if (filter.since !== undefined) {
    since = Date.parse(filter.since);
    if (Number.isNaN(since)) throw new Error(`--since needs a date such as 2026-11-29 or 2026-11-29T14:00:00Z; received ${filter.since}.`);
  }
  return rows.filter((row) => {
    if (since !== null && Date.parse(row.at) < since) return false;
    if (filter.meshBuildExact !== undefined && row.mesh.build !== filter.meshBuildExact) return false;
    if (filter.meshBuild !== undefined) {
      const wanted = filter.meshBuild;
      if (row.mesh.build !== wanted && row.mesh.version !== wanted && !row.mesh.build.includes(wanted)) return false;
    }
    return true;
  });
}

/** Linear-interpolated quantile of an ascending list (the usual "type 7"). */
export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) throw new Error("quantile of nothing");
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}

export const median = (values: number[]): number | null =>
  values.length === 0 ? null : quantile([...values].sort((a, b) => a - b), 0.5);

export type PathStats = {
  /** Runs that completed and were priced: what the median cost is taken over. */
  samples: number;
  medianUsd: number | null;
  /** Every run on the path, completed or not. */
  runs: number;
  passed: number;
  errors: number;
};

export type Comparison = {
  pairs: number;
  /** Median of (MESH − other) / other within a round, in percent. Negative: MESH is cheaper. */
  medianPercent: number | null;
  q1: number | null;
  q3: number | null;
  /** The interquartile range straddles zero: no effect can be claimed. */
  noise: boolean;
  /** Fewer than four pairs: the range means little yet. */
  fewPairs: boolean;
};

export type Block = {
  workload: string;
  /** The workload's weight in the task registry (the sum over its tasks); null if it is not registered. */
  weight: number | null;
  paths: Record<PathName, PathStats>;
  meshVsDirect: Comparison;
  meshVsPassthrough: Comparison;
  /** MESH passed less often than direct. */
  qualityRegression: boolean;
};

export type PhaseReport = { phase: Phase; workloads: Block[]; overall: Block };

export type Report = {
  costBasis: string;
  /** The sum of every registered task's weight: what each workload's weight is out of. */
  totalWeight: number;
  mesh: { version: string; build: string; policy: string; bins: string[] };
  from: string | null;
  to: string | null;
  runs: number;
  rounds: number;
  limitStops: number;
  models: string[];
  claudeVersions: string[];
  repeat: PhaseReport;
  first: PhaseReport;
  flags: string[];
};

export const COST_BASIS =
  "Costs are API-rate equivalents: every run used a Claude subscription login, so nothing was invoiced. " +
  "They are the provider's own token counts priced at MESH's published price list.";

const usable = (row: RunRow): boolean => row.error === null && row.costUsd !== null;

function pathStats(rows: RunRow[]): PathStats {
  const priced = rows.filter(usable).map((row) => row.costUsd!);
  return {
    samples: priced.length,
    medianUsd: median(priced),
    runs: rows.length,
    passed: rows.filter((row) => row.pass).length,
    errors: rows.filter((row) => row.error !== null).length,
  };
}

/** Pair MESH with another path on the same task in the same round, and summarise the differences. */
export function compare(rows: RunRow[], other: PathName): Comparison {
  const key = (row: RunRow): string => `${row.round}\u0000${row.draw ?? 0}\u0000${row.task}`;
  const others = new Map<string, RunRow>();
  for (const row of rows) if (row.path === other && usable(row)) others.set(key(row), row);
  const differences: number[] = [];
  for (const row of rows) {
    if (row.path !== "mesh" || !usable(row)) continue;
    const pair = others.get(key(row));
    if (pair === undefined || pair.costUsd === 0) continue;
    differences.push(((row.costUsd! - pair.costUsd!) / pair.costUsd!) * 100);
  }
  if (differences.length === 0) return { pairs: 0, medianPercent: null, q1: null, q3: null, noise: false, fewPairs: true };
  const sorted = differences.sort((a, b) => a - b);
  const q1 = quantile(sorted, 0.25);
  const q3 = quantile(sorted, 0.75);
  return {
    pairs: sorted.length,
    medianPercent: quantile(sorted, 0.5),
    q1,
    q3,
    noise: q1 <= 0 && q3 >= 0 && q1 !== q3,
    fewPairs: sorted.length < 4,
  };
}

const POLICY_NOTE: Record<string, string> = {
  default: "default: MESH was started in an empty home, so this is what a fresh install does. Theo off.",
  installed: "installed: this machine's ~/.mesh policy, which may differ from a fresh install. Theo off.",
  unrecorded: "not recorded (rows from before the policy was noted; MESH read this machine's ~/.mesh)",
};

export type Weights = { byWorkload: Record<string, number>; total: number };

function block(workload: string, rows: RunRow[], weights: Weights): Block {
  const paths = Object.fromEntries(ALL_PATHS.map((path) => [path, pathStats(rows.filter((row) => row.path === path))])) as Record<PathName, PathStats>;
  const rate = (stats: PathStats): number | null => (stats.runs === 0 ? null : stats.passed / stats.runs);
  const meshRate = rate(paths.mesh);
  const directRate = rate(paths.direct);
  return {
    workload,
    weight: weights.byWorkload[workload] ?? null,
    paths,
    meshVsDirect: compare(rows, "direct"),
    meshVsPassthrough: compare(rows, "passthrough"),
    qualityRegression: meshRate !== null && directRate !== null && meshRate < directRate,
  };
}

function phaseReport(phase: Phase, rows: RunRow[], weights: Weights): PhaseReport {
  const inPhase = rows.filter((row) => row.phase === phase);
  const workloads = [...new Set(inPhase.map((row) => row.workload))].sort();
  return {
    phase,
    workloads: workloads.map((workload) => block(workload, inPhase.filter((row) => row.workload === workload), weights)),
    overall: block("overall", inPhase, weights),
  };
}

/**
 * One report per MESH build in the rows, oldest build first. `weights` are the
 * task registry's as it stands now; the report shows them beside each workload.
 */
export function buildReports(rows: Row[], weights: Weights = workloadWeights()): Report[] {
  const builds = new Map<string, Row[]>();
  for (const row of rows) {
    const key = `${row.mesh.version}\u0000${row.mesh.build}\u0000${row.mesh.policy ?? "unrecorded"}`;
    builds.set(key, [...(builds.get(key) ?? []), row]);
  }
  return [...builds.values()].map((mine) => {
    const runs = mine.filter((row): row is RunRow => row.kind === "run");
    const times = mine.map((row) => row.at).sort();
    const repeat = phaseReport("repeat", runs, weights);
    const first = phaseReport("first", runs, weights);
    const flags: string[] = [];
    for (const report of [repeat, first]) {
      for (const item of report.workloads) {
        if (!item.qualityRegression) continue;
        flags.push(
          `QUALITY REGRESSION in "${item.workload}" (${report.phase} phase): MESH passed ${item.paths.mesh.passed} of ${item.paths.mesh.runs}, ` +
          `direct passed ${item.paths.direct.passed} of ${item.paths.direct.runs}. A saving that breaks the answer is a failure.`,
        );
      }
    }
    return {
      costBasis: COST_BASIS,
      totalWeight: weights.total,
      mesh: { version: mine[0]!.mesh.version, build: mine[0]!.mesh.build, policy: mine[0]!.mesh.policy ?? "unrecorded", bins: [...new Set(mine.map((row) => row.mesh.bin))] },
      from: times[0] ?? null,
      to: times[times.length - 1] ?? null,
      runs: runs.length,
      rounds: new Set(runs.map((row) => row.round)).size,
      limitStops: mine.length - runs.length,
      models: [...new Set(runs.flatMap((row) => Object.keys(row.usage)))].sort(),
      claudeVersions: [...new Set(mine.map((row) => row.claudeVersion))].sort(),
      repeat,
      first,
      flags,
    };
  });
}

const PATH_LABEL: Record<PathName, string> = { direct: "direct", passthrough: "pass-through", mesh: "mesh" };
const signed = (value: number): string => `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;

function comparisonLine(label: string, comparison: Comparison): string {
  if (comparison.pairs === 0 || comparison.medianPercent === null) return `    ${label.padEnd(26)} no pairs yet`;
  const notes = [
    comparison.noise ? "noise" : null,
    comparison.fewPairs ? "too few pairs to call" : null,
  ].filter((note) => note !== null).join(", ");
  return (
    `    ${label.padEnd(26)} ${signed(comparison.medianPercent).padStart(7)}   ` +
    `${comparison.pairs} pair${comparison.pairs === 1 ? "" : "s"}, IQR ${signed(comparison.q1!)} to ${signed(comparison.q3!)}` +
    (notes !== "" ? `   ${notes}` : "")
  );
}

function blockLines(item: Block, totalWeight: number): string[] {
  const lines = [`  ${item.workload}${item.weight !== null ? `   (weight ${item.weight} of ${totalWeight})` : ""}`, `    ${"path".padEnd(14)}${"runs".padStart(5)}${"priced".padStart(8)}${"median cost".padStart(14)}${"passed".padStart(9)}`];
  for (const path of ALL_PATHS) {
    const stats = item.paths[path];
    if (stats.runs === 0) continue;
    lines.push(
      `    ${PATH_LABEL[path].padEnd(14)}${String(stats.runs).padStart(5)}${String(stats.samples).padStart(8)}` +
      `${(stats.medianUsd === null ? "-" : `$${stats.medianUsd.toFixed(5)}`).padStart(14)}` +
      `${`${stats.passed}/${stats.runs}`.padStart(9)}` +
      (stats.errors > 0 ? `   (${stats.errors} did not complete)` : ""),
    );
  }
  if (item.paths.mesh.runs > 0 && item.paths.direct.runs > 0) lines.push(comparisonLine("mesh against direct", item.meshVsDirect));
  if (item.paths.mesh.runs > 0 && item.paths.passthrough.runs > 0) lines.push(comparisonLine("mesh against pass-through", item.meshVsPassthrough));
  if (item.qualityRegression) {
    lines.push(`    !!! QUALITY REGRESSION: MESH passed ${item.paths.mesh.passed}/${item.paths.mesh.runs}, direct ${item.paths.direct.passed}/${item.paths.direct.runs}. Whatever it saved, this is a failure.`);
  }
  lines.push("");
  return lines;
}

function phaseLines(report: PhaseReport, title: string, totalWeight: number): string[] {
  const lines = [title, ""];
  if (report.workloads.length === 0) return [...lines, "  no runs", ""];
  for (const item of report.workloads) lines.push(...blockLines(item, totalWeight));
  if (report.workloads.length > 1) lines.push(...blockLines(report.overall, totalWeight));
  return lines;
}

export function renderReport(report: Report): string {
  const day = (at: string | null): string => (at === null ? "-" : at.replace(/\.\d+Z$/, "Z"));
  const lines = [
    "MESH sandbox report",
    `  ${COST_BASIS}`,
    `  MESH build   ${report.mesh.version} (${report.mesh.build})   ${report.mesh.bins.join(", ")}`,
    `  MESH policy  ${POLICY_NOTE[report.mesh.policy] ?? report.mesh.policy}`,
    `  Runs         ${report.runs} in ${report.rounds} round${report.rounds === 1 ? "" : "s"}, ${day(report.from)} to ${day(report.to)}` +
      (report.limitStops > 0 ? `, ${report.limitStops} usage-limit stop${report.limitStops === 1 ? "" : "s"} (not counted as failures)` : ""),
    `  Models       ${report.models.join(", ") || "-"}   Claude Code ${report.claudeVersions.join(", ") || "-"}`,
    "  Percentages are the median of paired differences within a round (same task, same phase).",
    "  Negative means MESH is cheaper. \"noise\" means the interquartile range straddles zero.",
    "  A workload's weight is its share of the task registry; by default a round draws tasks in proportion to it.",
    "",
    ...phaseLines(report.repeat, "REPEAT phase: the second of two back-to-back runs, cache warm. Read this one.", report.totalWeight),
    ...phaseLines(report.first, "FIRST phase: the first run in a fresh working folder. Depends on what was cached before it.", report.totalWeight),
  ];
  if (report.flags.length > 0) {
    lines.push("FLAGS", "");
    for (const flag of report.flags) lines.push(`  !!! ${flag}`);
    lines.push("");
  } else {
    lines.push("No quality regression: MESH passed at least as often as direct in every workload.", "");
  }
  return lines.join("\n");
}

export function renderReports(reports: Report[], file: string): string {
  if (reports.length === 0) return `No runs recorded in ${file} for that selection.\n`;
  return reports.map(renderReport).join("\n");
}

export const REPORT_USAGE = `Usage: corepack pnpm sandbox:report [options]

  --out <dir>          where runs.jsonl lives (default ~/.mesh-sandbox)
  --mesh-build <id>    only this MESH build (or version)
  --since <date>       only runs at or after this ISO date or time
  --json               print the report as JSON
`;

export type ReportOptions = { out: string | null; json: boolean; filter: ReportFilter };

export function parseReportArgs(argv: string[]): ReportOptions {
  const options: ReportOptions = { out: null, json: false, filter: {} };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]!;
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${key} needs a value.`);
      index += 1;
      return next;
    };
    if (key === "--out") options.out = value();
    else if (key === "--mesh-build") options.filter.meshBuild = value();
    else if (key === "--since") options.filter.since = value();
    else if (key === "--json") options.json = true;
    else throw new Error(`Unknown option ${key}.\n\n${REPORT_USAGE}`);
  }
  return options;
}

/** The report for a runs file, as text or JSON. */
export function reportText(outDir: string, filter: ReportFilter, json: boolean): string {
  const file = join(outDir, "runs.jsonl");
  const reports = buildReports(filterRows(readRows(file), filter));
  return json ? `${JSON.stringify({ file, reports }, null, 2)}\n` : renderReports(reports, file);
}
