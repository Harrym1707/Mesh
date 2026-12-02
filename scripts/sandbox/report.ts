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
 *
 * A cache hit on one side and a miss on the other is not a saving either. A
 * cache write costs many times a cache read, so a pair where one run wrote a
 * prefix the other read differs in cost by far more than any lever saves, for
 * a reason that has nothing to do with the path. Such pairs are set aside from
 * the median and counted, with which side was the warm one: if MESH is warm
 * every time, that is an effect worth a look; if it splits, it was chance.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { workloadWeights } from "./tasks/index.js";
import { ALL_PATHS, ROW_SCHEMA, type BuiltInPath, type Conditions, type PathName, type Phase, type Row, type RunRow } from "./types.js";
import { publishedPrice, type Pricer } from "./usage.js";

export type ReportFilter = {
  /** Keep rows whose MESH build or version equals this, or whose build contains it. */
  meshBuild?: string;
  /** Keep rows whose build is exactly this. */
  meshBuildExact?: string;
  /** Keep rows at or after this ISO date or time. */
  since?: string;
};

/**
 * The rows of a runs file in the current schema, and how many older ones were
 * left out. Older rows over-counted resumed sessions and shared a cache
 * between paths, so they cannot be mixed with these.
 */
export function readRunsFile(file: string): { rows: Row[]; older: number } {
  if (!existsSync(file)) return { rows: [], older: 0 };
  const rows: Row[] = [];
  let older = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row = JSON.parse(line) as Row;
      if (row.kind !== "run" && row.kind !== "limit") continue;
      if ((row.schema as number) === ROW_SCHEMA) rows.push(row);
      else older += 1;
    } catch { /* a line cut short by a crash: skip it */ }
  }
  return { rows, older };
}

export const readRows = (file: string): Row[] => readRunsFile(file).rows;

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
  /** Median cache tokens read and written, over the same runs as the cost. */
  medianCacheRead: number | null;
  medianCacheWrite: number | null;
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
  /** Pairs left out of the figures above because the two runs were in different cache states. */
  setAside: number;
  /** Of those, how many had MESH as the side that read what the other wrote, and the reverse. */
  meshWarm: number;
  meshCold: number;
};

/**
 * A rival's figures. In a Comparison here the "mesh" counts (`meshWarm`,
 * `meshCold`) are the rival's: it is the subject of the comparison.
 */
export type RivalBlock = {
  path: string;
  vsDirect: Comparison;
  vsPassthrough: Comparison;
  /** The rival passed less often than direct. */
  qualityRegression: boolean;
  /** Requests of the rival's own making that our back proxy refused. */
  refused: number;
  /** Only for a `mesh+…` path: against default MESH, and what MESH's ledger says acted on its runs. */
  vsMesh?: Comparison;
  ledger?: { requests: number; levers: Record<string, number> };
};

export type Block = {
  workload: string;
  /** The workload's weight in the task registry (the sum over its tasks); null if it is not registered. */
  weight: number | null;
  /** The three built-in paths always, and every rival path that has runs. */
  paths: Record<string, PathStats>;
  meshVsDirect: Comparison;
  meshVsPassthrough: Comparison;
  /** MESH passed less often than direct. */
  qualityRegression: boolean;
  /** Each rival tool that ran on this workload, compared the same way MESH is. */
  rivals: RivalBlock[];
  /** From MESH's own ledger, over the mesh-path runs: requests it handled and how often each lever acted. */
  meshRequests: number;
  meshLevers: Record<string, number>;
};

export type PhaseReport = { phase: Phase; workloads: Block[]; overall: Block };

export type Report = {
  costBasis: string;
  /** The sum of every registered task's weight: what each workload's weight is out of. */
  totalWeight: number;
  mesh: { version: string; build: string; policy: string; bins: string[] };
  conditions: Conditions;
  /** The rival tools in these runs: which version, how each attaches, how its processes were confined. */
  rivals: Array<{ name: string; version: string; kind: string; isolation: string }>;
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

/** A run's cache tokens over every model it used. */
export function cacheTokens(row: RunRow): { read: number; write: number; write1h: number } {
  const models = Object.values(row.usage);
  return {
    read: models.reduce((sum, model) => sum + model.cacheRead, 0),
    write: models.reduce((sum, model) => sum + model.cacheWrite5m + model.cacheWrite1h, 0),
    write1h: models.reduce((sum, model) => sum + model.cacheWrite1h, 0),
  };
}

function pathStats(rows: RunRow[]): PathStats {
  const good = rows.filter(usable);
  return {
    samples: good.length,
    medianUsd: median(good.map((row) => row.costUsd!)),
    runs: rows.length,
    passed: rows.filter((row) => row.pass).length,
    errors: rows.filter((row) => row.error !== null).length,
    medianCacheRead: median(good.map((row) => cacheTokens(row).read)),
    medianCacheWrite: median(good.map((row) => cacheTokens(row).write)),
  };
}

/** Under this share of the cheaper run's cost, a difference in cache state is not worth setting a pair aside for. */
const CACHE_STATE_SHARE = 0.02;

/**
 * Whether two runs of a pair were in different cache states, and which was the
 * cold one. The sign of it is tokens that one run wrote to the cache and the
 * other read from it: one side's writes are higher and its reads lower by
 * about the same amount. (A lever that removes tokens lowers both, which is
 * not this.) It counts when what those tokens cost extra as writes is at least
 * 2% of the cheaper run.
 */
export function cacheStateDiffers(mesh: RunRow, other: RunRow, price: Pricer = publishedPrice): "mesh-cold" | "mesh-warm" | null {
  const a = cacheTokens(mesh);
  const b = cacheTokens(other);
  const meshCold = Math.min(a.write - b.write, b.read - a.read);
  const meshWarm = Math.min(b.write - a.write, a.read - b.read);
  const moved = Math.max(meshCold, meshWarm);
  if (moved < 64) return null;
  const cold = meshCold >= meshWarm ? mesh : other;
  // Price the moved tokens as the cold run wrote them, against reading them.
  const [model] = Object.entries(cold.usage).sort((left, right) =>
    (right[1].cacheWrite5m + right[1].cacheWrite1h) - (left[1].cacheWrite5m + left[1].cacheWrite1h))[0] ?? [];
  const blank = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  const coldTokens = cacheTokens(cold);
  const asWrite = model === undefined ? null : price(model, coldTokens.write1h * 2 >= coldTokens.write ? { ...blank, cacheWrite1h: moved } : { ...blank, cacheWrite5m: moved });
  const asRead = model === undefined ? null : price(model, { ...blank, cacheRead: moved });
  const cheaper = Math.min(mesh.costUsd ?? Infinity, other.costUsd ?? Infinity);
  const matters = asWrite !== null && asRead !== null && Number.isFinite(cheaper)
    ? asWrite - asRead >= CACHE_STATE_SHARE * cheaper
    : moved >= 1024; // unpriced: fall back to a prefix big enough to be a cache entry of its own
  if (!matters) return null;
  return meshCold >= meshWarm ? "mesh-cold" : "mesh-warm";
}

/** Pair MESH with another path on the same task in the same round, and summarise the differences. */
/** From MESH's own ledger, over one path's runs: requests it handled and how often each lever acted. */
function ledgerOf(rows: RunRow[], path: string): { requests: number; levers: Record<string, number> } {
  const levers: Record<string, number> = {};
  let requests = 0;
  for (const row of rows) {
    if (row.path !== path || row.meshLedger === undefined) continue;
    requests += row.meshLedger.requests;
    for (const [lever, times] of Object.entries(row.meshLedger.levers)) levers[lever] = (levers[lever] ?? 0) + times;
  }
  return { requests, levers };
}

export function compare(rows: RunRow[], other: PathName, price: Pricer = publishedPrice, subject: PathName = "mesh"): Comparison {
  const key = (row: RunRow): string => `${row.round}\u0000${row.draw ?? 0}\u0000${row.task}`;
  const others = new Map<string, RunRow>();
  for (const row of rows) if (row.path === other && usable(row)) others.set(key(row), row);
  const differences: number[] = [];
  let meshWarm = 0;
  let meshCold = 0;
  for (const row of rows) {
    if (row.path !== subject || !usable(row)) continue;
    const pair = others.get(key(row));
    if (pair === undefined || pair.costUsd === 0) continue;
    const state = cacheStateDiffers(row, pair, price);
    if (state === "mesh-warm") { meshWarm += 1; continue; }
    if (state === "mesh-cold") { meshCold += 1; continue; }
    differences.push(((row.costUsd! - pair.costUsd!) / pair.costUsd!) * 100);
  }
  const aside = { setAside: meshWarm + meshCold, meshWarm, meshCold };
  if (differences.length === 0) return { pairs: 0, medianPercent: null, q1: null, q3: null, noise: false, fewPairs: true, ...aside };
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
    ...aside,
  };
}

const POLICY_NOTE: Record<string, string> = {
  default: "default: MESH was started in an empty home, so this is what a fresh install does. Theo off.",
  installed: "installed: this machine's ~/.mesh policy, which may differ from a fresh install. Theo off.",
  unrecorded: "not recorded (rows from before the policy was noted; MESH read this machine's ~/.mesh)",
};

export type Weights = { byWorkload: Record<string, number>; total: number };

function block(workload: string, rows: RunRow[], weights: Weights): Block {
  const rivalPaths = [...new Set(rows.map((row) => row.path).filter((path) => !(ALL_PATHS as readonly string[]).includes(path)))].sort();
  const paths: Record<string, PathStats> = Object.fromEntries([...ALL_PATHS, ...rivalPaths].map((path) => [path, pathStats(rows.filter((row) => row.path === path))]));
  const rate = (stats: PathStats): number | null => (stats.runs === 0 ? null : stats.passed / stats.runs);
  const meshRate = rate(paths.mesh!);
  const directRate = rate(paths.direct!);
  const rivals: RivalBlock[] = rivalPaths.map((path) => {
    const mine = rate(paths[path]!);
    return {
      path,
      vsDirect: compare(rows, "direct", publishedPrice, path as PathName),
      vsPassthrough: compare(rows, "passthrough", publishedPrice, path as PathName),
      qualityRegression: mine !== null && directRate !== null && mine < directRate,
      refused: rows.reduce((sum, row) => sum + (row.path === path ? row.rival?.refused ?? 0 : 0), 0),
      ...(path.startsWith("mesh+") ? { vsMesh: compare(rows, "mesh", publishedPrice, path as PathName), ledger: ledgerOf(rows, path) } : {}),
    };
  });
  const { requests: meshRequests, levers: meshLevers } = ledgerOf(rows, "mesh");
  return {
    workload,
    weight: weights.byWorkload[workload] ?? null,
    paths,
    meshVsDirect: compare(rows, "direct"),
    meshVsPassthrough: compare(rows, "passthrough"),
    qualityRegression: meshRate !== null && directRate !== null && meshRate < directRate,
    rivals,
    meshRequests,
    meshLevers,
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
    const key = `${row.mesh.version}\u0000${row.mesh.build}\u0000${row.mesh.policy ?? "unrecorded"}\u0000${row.conditions.tokenReminder}\u0000${row.conditions.cacheTag}\u0000${row.conditions.naive === true}`;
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
        const direct = item.paths.direct!;
        const regressed = [
          ...(item.qualityRegression ? [["MESH", item.paths.mesh!] as const] : []),
          ...item.rivals.filter((rival) => rival.qualityRegression).map((rival) => [rival.path, item.paths[rival.path]!] as const),
        ];
        for (const [who, stats] of regressed) {
          flags.push(
            `QUALITY REGRESSION in "${item.workload}" (${report.phase} phase): ${who} passed ${stats.passed} of ${stats.runs}, ` +
            `direct passed ${direct.passed} of ${direct.runs}. A saving that breaks the answer is a failure.`,
          );
        }
      }
    }
    return {
      costBasis: COST_BASIS,
      totalWeight: weights.total,
      conditions: mine[0]!.conditions,
      rivals: [...new Map(runs.filter((row) => row.rival !== undefined).map((row) => {
        const { name, version, kind, isolation } = row.rival!;
        return [`${name}\u0000${version}\u0000${isolation}`, { name, version, kind, isolation }] as const;
      })).values()],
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

const CONDITION_NOTE = {
  tokenReminder: {
    natural: "Claude Code's token reminder left as each path has it; one settling call at each change of path.",
    off: "Claude Code's token reminder pinned off on every path (the direct path really carries it).",
  },
  tagged: "Each path's content carried its own tag, so no path read a cache another path wrote.",
  untagged: "Paths were NOT tagged: they shared the provider's cache, so who went first matters.",
} as const;

const PATH_LABEL: Record<string, string> = { direct: "direct", passthrough: "pass-through", mesh: "mesh" };

const RIVAL_NOTE: Record<string, string> = {
  transformer: "body transformer: a child process given only the request body",
  proxy: "proxy, sandwiched: it held a one-request ticket, never the login",
  hook: "Claude Code hook, each command of its wrapped",
  prompt: "prompt text only; no code of its runs",
};
const ISOLATION_NOTE: Record<string, string> = {
  "sandbox-exec": "its processes had no network beyond our proxy and no credential stores",
  none: "NOT sandboxed",
  "not-needed": "nothing to confine",
};
const signed = (value: number): string => `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;

function comparisonLine(label: string, comparison: Comparison, who = "MESH", width = 26): string {
  const aside = comparison.setAside === 0 ? "" :
    `${comparison.setAside} pair${comparison.setAside === 1 ? "" : "s"} set aside, cache state differs ` +
    `(${who} the warm side in ${comparison.meshWarm}, the cold side in ${comparison.meshCold})`;
  if (comparison.pairs === 0 || comparison.medianPercent === null) {
    return `    ${label.padEnd(width)} no like-for-like pairs yet${aside !== "" ? `; ${aside}` : ""}`;
  }
  const notes = [
    comparison.noise ? "noise" : null,
    comparison.fewPairs ? "too few pairs to call" : null,
  ].filter((note) => note !== null).join(", ");
  return (
    `    ${label.padEnd(width)} ${signed(comparison.medianPercent).padStart(7)}   ` +
    `${comparison.pairs} pair${comparison.pairs === 1 ? "" : "s"}, IQR ${signed(comparison.q1!)} to ${signed(comparison.q3!)}` +
    (notes !== "" ? `   ${notes}` : "") +
    (aside !== "" ? `\n    ${"".padEnd(width)}           ${aside}` : "")
  );
}

const tokens = (value: number | null): string => (value === null ? "-" : Math.round(value).toLocaleString("en-US"));

function blockLines(item: Block, totalWeight: number): string[] {
  const lines = [
    `  ${item.workload}${item.weight !== null ? `   (weight ${item.weight} of ${totalWeight})` : ""}`,
    `    ${"path".padEnd(14)}${"runs".padStart(5)}${"priced".padStart(8)}${"median cost".padStart(14)}${"cache read".padStart(12)}${"cache write".padStart(13)}${"passed".padStart(9)}`,
  ];
  const shown = [...ALL_PATHS, ...item.rivals.map((rival) => rival.path)];
  const nameWidth = Math.max(14, ...shown.map((path) => (PATH_LABEL[path] ?? path).length + 2));
  lines[1] = `    ${"path".padEnd(nameWidth)}${lines[1]!.slice(4 + 14)}`;
  for (const path of shown) {
    const stats = item.paths[path]!;
    if (stats.runs === 0) continue;
    lines.push(
      `    ${(PATH_LABEL[path] ?? path).padEnd(nameWidth)}${String(stats.runs).padStart(5)}${String(stats.samples).padStart(8)}` +
      `${(stats.medianUsd === null ? "-" : `$${stats.medianUsd.toFixed(5)}`).padStart(14)}` +
      `${tokens(stats.medianCacheRead).padStart(12)}${tokens(stats.medianCacheWrite).padStart(13)}` +
      `${`${stats.passed}/${stats.runs}`.padStart(9)}` +
      (stats.errors > 0 ? `   (${stats.errors} did not complete)` : ""),
    );
  }
  const labelWidth = Math.max(26, ...item.rivals.map((rival) => `${rival.path} against pass-through`.length + 1));
  const { direct, passthrough, mesh } = item.paths as Record<BuiltInPath, PathStats>;
  if (mesh.runs > 0 && direct.runs > 0) lines.push(comparisonLine("mesh against direct", item.meshVsDirect, "MESH", labelWidth));
  if (mesh.runs > 0 && passthrough.runs > 0) lines.push(comparisonLine("mesh against pass-through", item.meshVsPassthrough, "MESH", labelWidth));
  for (const rival of item.rivals) {
    if (direct.runs > 0) lines.push(comparisonLine(`${rival.path} against direct`, rival.vsDirect, rival.path, labelWidth));
    if (passthrough.runs > 0) lines.push(comparisonLine(`${rival.path} against pass-through`, rival.vsPassthrough, rival.path, labelWidth));
    if (rival.vsMesh !== undefined && mesh.runs > 0) lines.push(comparisonLine(`${rival.path} against mesh`, rival.vsMesh, rival.path, labelWidth));
    if (rival.refused > 0) lines.push(`    ${rival.path} made ${rival.refused} request${rival.refused === 1 ? "" : "s"} of its own that were refused (no credential was attached)`);
  }
  if (item.meshRequests > 0) {
    const acted = Object.entries(item.meshLevers).sort((left, right) => right[1] - left[1]).map(([lever, times]) => `${lever} on ${times}`).join(", ");
    lines.push(`    MESH levers that acted     ${acted !== "" ? acted : "none"}, of ${item.meshRequests} request${item.meshRequests === 1 ? "" : "s"} (from MESH's ledger)`);
  }
  for (const rival of item.rivals) {
    if (rival.ledger === undefined || rival.ledger.requests === 0) continue;
    const acted = Object.entries(rival.ledger.levers).sort((left, right) => right[1] - left[1]).map(([lever, times]) => `${lever} on ${times}`).join(", ");
    lines.push(`    ${rival.path} levers that acted     ${acted !== "" ? acted : "none"}, of ${rival.ledger.requests} request${rival.ledger.requests === 1 ? "" : "s"}`);
  }
  if (item.qualityRegression) {
    lines.push(`    !!! QUALITY REGRESSION: MESH passed ${mesh.passed}/${mesh.runs}, direct ${direct.passed}/${direct.runs}. Whatever it saved, this is a failure.`);
  }
  for (const rival of item.rivals.filter((candidate) => candidate.qualityRegression)) {
    const stats = item.paths[rival.path]!;
    lines.push(`    !!! QUALITY REGRESSION: ${rival.path} passed ${stats.passed}/${stats.runs}, direct ${direct.passed}/${direct.runs}. Whatever it saved, this is a failure.`);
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
    ...report.rivals.map((rival, index) =>
      `  ${index === 0 ? "Rivals      " : "            "} rival:${rival.name} ${rival.version} (${RIVAL_NOTE[rival.kind] ?? rival.kind}; ${ISOLATION_NOTE[rival.isolation] ?? rival.isolation})`),
    `  Client       ${CONDITION_NOTE.tokenReminder[report.conditions.tokenReminder]}`,
    `               ${report.conditions.cacheTag ? CONDITION_NOTE.tagged : CONDITION_NOTE.untagged}`,
    ...(report.conditions.naive === true ? ["               naive agent: Claude Code's own cache marks were taken out before every path, as an agent built without prompt caching sends"] : []),
    "  Percentages are the median of paired differences within a round (same task, same phase).",
    "  Negative means MESH is cheaper. \"noise\" means the interquartile range straddles zero.",
    "  Cache read and write are median tokens a run. A pair is set aside, not counted, when one run wrote",
    "  to the cache what the other read from it: that difference is cache state, not a saving.",
    "  A workload's weight is its share of the task registry; by default a round draws tasks in proportion to it.",
    "",
    ...phaseLines(report.repeat, "REPEAT phase: the second of two back-to-back runs, reading the cache its first run wrote. Read this one.", report.totalWeight),
    ...phaseLines(report.first, report.conditions.cacheTag
      ? "FIRST phase: the first run on a path, cache cold for the task's own content."
      : "FIRST phase: the first run in a fresh working folder. Depends on what was cached before it.", report.totalWeight),
  ];
  if (report.flags.length > 0) {
    lines.push("FLAGS", "");
    for (const flag of report.flags) lines.push(`  !!! ${flag}`);
    lines.push("");
  } else {
    lines.push(`No quality regression: MESH${report.rivals.length > 0 ? " and every rival" : ""} passed at least as often as direct in every workload.`, "");
  }
  return lines.join("\n");
}

const olderNote = (older: number): string => older === 0 ? "" :
  `${older} earlier row${older === 1 ? "" : "s"} in the file ${older === 1 ? "was" : "were"} not read: recorded before resumed sessions were counted correctly ` +
  "and before paths stopped sharing a cache.\n";

export function renderReports(reports: Report[], file: string, older = 0): string {
  if (reports.length === 0) return `No runs recorded in ${file} for that selection.\n${olderNote(older)}`;
  return reports.map(renderReport).join("\n") + (older > 0 ? `\n${olderNote(older)}` : "");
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
  const { rows, older } = readRunsFile(file);
  const reports = buildReports(filterRows(rows, filter));
  return json ? `${JSON.stringify({ file, olderRowsNotRead: older, reports }, null, 2)}\n` : renderReports(reports, file, older);
}
