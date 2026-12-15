/**
 * Reading the sandbox's rows: where the cost sits (the diagnosis) and whether
 * a candidate build is cheaper than `main` (the judgement).
 *
 * Pure functions over rows the sandbox recorded (scripts/sandbox). Nothing
 * here runs a model and nothing here makes a number up: every figure is the
 * provider's own token count priced at MESH's published list, exactly as the
 * sandbox's report prices it. The pairing, the set-asides for cache luck and
 * the quartiles are the sandbox's own (`compare`); this file only sets two of
 * its results side by side.
 */

import { compare, median, type Comparison } from "../../scripts/sandbox/report.js";
import type { Phase, Row, RunRow, TokenClasses } from "../../scripts/sandbox/types.js";
import { publishedPrice, type Pricer } from "../../scripts/sandbox/usage.js";

export const COST_CLASSES = ["input", "cacheWrite", "cacheRead", "output"] as const;
export type CostClass = (typeof COST_CLASSES)[number];
export const CLASS_LABEL: Record<CostClass, string> = { input: "fresh input", cacheWrite: "cache writes", cacheRead: "cache reads", output: "output" };

/** The workload that exists to show MESH does no harm. Never a target; always a guard. */
export const CONTROL_WORKLOAD = "already lean";

/** The sandbox's rule tasks (scripts/sandbox/tasks/rules.ts): no share of spend, they ask whether the agent still keeps its working rules. */
export const RULES_WORKLOAD = "keeping the rules";

/**
 * Where spend sits by workload, from brain/business/workload-demand-2026-11-29.md
 * (set 2026-11-29; the split between non-coding workloads is a judgement, not
 * a measured share). The sandbox's task registry carries the weights of the
 * workloads it can measure; this list is only used to say which workloads it
 * cannot measure yet.
 */
export const DEMAND_WEIGHTS: Record<string, number> = {
  "coding agent": 25, "codebase question": 10, "tool-heavy agent": 12, "multi-agent": 8, "browsing agent": 5,
  "document Q&A": 12, "multi-turn support chat": 10, "batch classification": 6, "structured extraction": 6, "already lean": 6,
};

const PHASE_ORDER: readonly Phase[] = ["repeat", "first"];
const BLANK: TokenClasses = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
const isRun = (row: Row): row is RunRow => row.kind === "run";
const usable = (row: RunRow): boolean => row.error === null && row.costUsd !== null;
const same = (left: string, right: string): boolean => left.trim().toLowerCase() === right.trim().toLowerCase();

/**
 * What one run cost, split by token class. Null when a model has no price.
 * Each class is priced on its own, so a price that depends on the size of the
 * whole request (a long-context tier) is not reproduced; shares are of the sum
 * of the four parts.
 */
export function costByClass(row: RunRow, price: Pricer = publishedPrice): Record<CostClass, number> | null {
  const out: Record<CostClass, number> = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  for (const [model, tokens] of Object.entries(row.usage)) {
    const parts: Record<CostClass, number | null> = {
      input: price(model, { ...BLANK, input: tokens.input }),
      cacheWrite: price(model, { ...BLANK, cacheWrite5m: tokens.cacheWrite5m, cacheWrite1h: tokens.cacheWrite1h }),
      cacheRead: price(model, { ...BLANK, cacheRead: tokens.cacheRead }),
      output: price(model, { ...BLANK, output: tokens.output }),
    };
    for (const name of COST_CLASSES) {
      const value = parts[name];
      if (value === null) return null;
      out[name] += value;
    }
  }
  return out;
}

export type PassCount = { runs: number; passed: number; errors: number };
const passCount = (rows: RunRow[]): PassCount => ({
  runs: rows.length, passed: rows.filter((row) => row.pass).length, errors: rows.filter((row) => row.error !== null).length,
});
const rate = (count: PassCount): number | null => (count.runs === 0 ? null : count.passed / count.runs);

// ---------------------------------------------------------------------------
// The diagnosis
// ---------------------------------------------------------------------------

export type PhaseDiagnosis = {
  /** The path the bill is read from: pass-through (no lever), else direct, else mesh. */
  path: "passthrough" | "direct" | "mesh";
  /** Completed, priced runs on that path. */
  runs: number;
  medianUsd: number;
  /** Each class's share of that path's summed cost, 0 to 1. */
  classShare: Record<CostClass, number>;
  /** What the MESH build under test did against the pass-through, as the sandbox pairs it. */
  meshVsPassthrough: Comparison;
  meshRequests: number;
  meshLevers: Record<string, number>;
  passed: { passthrough: PassCount; mesh: PassCount };
};

export type WorkloadDiagnosis = {
  workload: string;
  /** The sandbox registry's weight for it; null when it is not registered. */
  weight: number | null;
  /** Its weight as a share of the weights of the workloads with rows. */
  weightShare: number;
  phases: Partial<Record<Phase, PhaseDiagnosis>>;
};

export type Target = {
  workload: string;
  costClass: CostClass;
  phase: Phase;
  weightShare: number;
  classShare: number;
  /** weightShare x classShare: the share of weighted spend that sits in this bucket. */
  score: number;
};

export type Diagnosis = {
  at: string;
  /** Run rows read, and the span they cover. */
  runs: number;
  from: string | null;
  to: string | null;
  models: string[];
  /** The MESH builds whose rows gave the "what MESH does today" figures. */
  meshBuilds: string[];
  workloads: WorkloadDiagnosis[];
  /** Buckets in order of how much weighted spend sits in them. The control workload is never one. */
  targets: Target[];
  /** Workloads the demand weights name that the sandbox has no rows for. */
  unmeasured: { workload: string; weight: number }[];
  notes: string[];
};

export type Weights = { byWorkload: Record<string, number>; total: number };

/**
 * Where the cost sits. `rows` are every row to read the bill from (the
 * pass-through path costs the same whichever MESH build was beside it);
 * `meshRows` are the rows of the build that stands for `main`, used for what
 * MESH does today. Rows taken under other conditions than the newest row's
 * are left out, as the sandbox's report keeps them apart.
 */
export function diagnose(input: { rows: Row[]; meshRows?: Row[]; weights: Weights; at: string; price?: Pricer }): Diagnosis {
  const price = input.price ?? publishedPrice;
  const everything = input.rows.filter(isRun).filter((row) => !same(row.workload, RULES_WORKLOAD));
  const notes: string[] = [];
  // Rows of the stand-in agent that does not cache (--naive-agent) describe another client's bill, and the judge never runs that way.
  const all = everything.filter((row) => row.conditions.naive !== true);
  if (all.length < everything.length) notes.push(`${everything.length - all.length} rows of the agent that does not cache (--naive-agent) were left out: the judge measures Claude Code as it is.`);
  const newest = [...all].sort((left, right) => left.at.localeCompare(right.at)).at(-1);
  const comparable = (row: RunRow): boolean => newest === undefined ||
    (row.conditions.tokenReminder === newest.conditions.tokenReminder && row.conditions.cacheTag === newest.conditions.cacheTag);
  const runs = all.filter(comparable);
  if (runs.length < all.length) notes.push(`${all.length - runs.length} rows taken under other conditions (token reminder, cache tag) were left out.`);
  const meshRuns = (input.meshRows ?? input.rows).filter(isRun).filter((row) => row.conditions.naive !== true && !same(row.workload, RULES_WORKLOAD)).filter(comparable);

  const measured = [...new Set(runs.map((row) => row.workload))];
  const weightOf = (workload: string): number | null => input.weights.byWorkload[workload] ?? null;
  const totalWeight = measured.reduce((sum, workload) => sum + (weightOf(workload) ?? 0), 0);

  const workloads: WorkloadDiagnosis[] = measured.map((workload) => {
    const phases: Partial<Record<Phase, PhaseDiagnosis>> = {};
    for (const phase of PHASE_ORDER) {
      const here = runs.filter((row) => row.workload === workload && row.phase === phase);
      const path = (["passthrough", "direct", "mesh"] as const).find((name) => here.some((row) => row.path === name && usable(row)));
      if (path === undefined) continue;
      const bill = here.filter((row) => row.path === path && usable(row));
      const sums: Record<CostClass, number> = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
      for (const row of bill) {
        const parts = costByClass(row, price);
        if (parts === null) continue;
        for (const name of COST_CLASSES) sums[name] += parts[name];
      }
      const total = COST_CLASSES.reduce((sum, name) => sum + sums[name], 0);
      const mesh = meshRuns.filter((row) => row.workload === workload && row.phase === phase);
      const meshLevers: Record<string, number> = {};
      let meshRequests = 0;
      for (const row of mesh) {
        if (row.path !== "mesh" || row.meshLedger === undefined) continue;
        meshRequests += row.meshLedger.requests;
        for (const [lever, times] of Object.entries(row.meshLedger.levers)) meshLevers[lever] = (meshLevers[lever] ?? 0) + times;
      }
      phases[phase] = {
        path,
        runs: bill.length,
        medianUsd: median(bill.map((row) => row.costUsd!)) ?? 0,
        classShare: Object.fromEntries(COST_CLASSES.map((name) => [name, total === 0 ? 0 : sums[name] / total])) as Record<CostClass, number>,
        meshVsPassthrough: compare(mesh, "passthrough", price),
        meshRequests,
        meshLevers,
        passed: { passthrough: passCount(mesh.filter((row) => row.path === "passthrough")), mesh: passCount(mesh.filter((row) => row.path === "mesh")) },
      };
    }
    const weight = weightOf(workload);
    return { workload, weight, weightShare: totalWeight === 0 || weight === null ? 0 : weight / totalWeight, phases };
  }).sort((left, right) => (right.weight ?? 0) - (left.weight ?? 0) || left.workload.localeCompare(right.workload));

  // A bucket is ranked on the warm (repeat) phase, where a long session spends
  // its money; a workload with no repeat rows yet is ranked on its first phase.
  const targets: Target[] = [];
  for (const item of workloads) {
    if (same(item.workload, CONTROL_WORKLOAD) || item.weightShare === 0) continue;
    const phase = PHASE_ORDER.find((name) => item.phases[name] !== undefined);
    if (phase === undefined) continue;
    for (const costClass of COST_CLASSES) {
      const classShare = item.phases[phase]!.classShare[costClass];
      if (classShare <= 0) continue;
      targets.push({ workload: item.workload, costClass, phase, weightShare: item.weightShare, classShare, score: item.weightShare * classShare });
    }
  }
  targets.sort((left, right) => right.score - left.score);

  const unmeasured = Object.entries(DEMAND_WEIGHTS)
    .filter(([workload]) => !measured.some((name) => same(name, workload)))
    .map(([workload, weight]) => ({ workload, weight }));
  const unregistered = measured.filter((workload) => weightOf(workload) === null);
  if (unregistered.length > 0) notes.push(`No weight is registered for: ${unregistered.join(", ")}. They are shown but not ranked.`);
  if (runs.length === 0) notes.push("The sandbox has recorded no rows. Run `corepack pnpm sandbox --all --rounds 4` to give the lab a bill to read.");

  const times = runs.map((row) => row.at).sort();
  return {
    at: input.at,
    runs: runs.length,
    from: times[0] ?? null,
    to: times.at(-1) ?? null,
    models: [...new Set(runs.flatMap((row) => Object.keys(row.usage)))].sort(),
    meshBuilds: [...new Set(meshRuns.map((row) => `${row.mesh.version} ${row.mesh.build}`))].sort(),
    workloads,
    targets,
    unmeasured,
    notes,
  };
}

const percent = (share: number): string => `${(share * 100).toFixed(0)}%`;
const signed = (value: number | null): string => (value === null ? "-" : `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`);

function comparisonText(comparison: Comparison): string {
  if (comparison.pairs === 0 || comparison.medianPercent === null) return "no like-for-like pairs";
  return `${signed(comparison.medianPercent)} (IQR ${signed(comparison.q1)} to ${signed(comparison.q3)}, ${comparison.pairs} pairs${comparison.noise ? ", noise" : ""}${comparison.fewPairs ? ", too few to call" : ""})`;
}

/** The diagnosis as text, for `autolab diagnose`, the dashboard and the build agent's brief. */
export function renderDiagnosis(diagnosis: Diagnosis): string {
  const lines = [
    `Where the cost sits, from ${diagnosis.runs} sandbox runs${diagnosis.from ? ` (${diagnosis.from.slice(0, 10)} to ${diagnosis.to!.slice(0, 10)})` : ""}.`,
    "Costs are API-rate equivalents of the provider's own token counts, at MESH's published price list.",
    "",
  ];
  for (const item of diagnosis.workloads) {
    lines.push(`${item.workload}${item.weight !== null ? `   weight ${item.weight} (${percent(item.weightShare)} of the measured weight)` : "   no registered weight"}`);
    for (const phase of PHASE_ORDER) {
      const view = item.phases[phase];
      if (view === undefined) continue;
      lines.push(
        `  ${phase.padEnd(6)} ${view.path} median $${view.medianUsd.toFixed(5)} over ${view.runs} runs: ` +
        COST_CLASSES.map((name) => `${CLASS_LABEL[name]} ${percent(view.classShare[name])}`).join(", "),
      );
      const acted = Object.entries(view.meshLevers).map(([lever, times]) => `${lever} on ${times}`).join(", ");
      lines.push(`         MESH against pass-through ${comparisonText(view.meshVsPassthrough)}; levers that acted: ${acted !== "" ? acted : "none"} of ${view.meshRequests} requests`);
    }
  }
  if (diagnosis.targets.length > 0) {
    lines.push("", "Buckets by share of weighted spend:");
    for (const target of diagnosis.targets.slice(0, 8)) {
      lines.push(`  ${percent(target.score).padStart(4)}  ${target.workload}: ${CLASS_LABEL[target.costClass]} (${percent(target.classShare)} of its ${target.phase}-phase cost)`);
    }
  }
  if (diagnosis.unmeasured.length > 0) {
    lines.push("", `Not measured, because the sandbox has no rows for them: ${diagnosis.unmeasured.map((entry) => `${entry.workload} (weight ${entry.weight})`).join(", ")}.`);
  }
  for (const note of diagnosis.notes) lines.push("", note);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The judgement: a candidate build against `main`
// ---------------------------------------------------------------------------

/** Fewer like-for-like pairs than this in either arm and no call is made (the sandbox's own "too few pairs" line). */
export const MIN_PAIRS = 4;
/** A saving smaller than this many points of the pass-through cost is not worth a pull request. */
export const MIN_SAVING_POINTS = 1;
/** A rise of at least this many points, clear of the noise, fails the candidate. */
export const MAX_HARM_POINTS = 0.5;

export type Effect = "cheaper" | "dearer" | "noise" | "too-few";

export type ArmView = { comparison: Comparison; mesh: PassCount; passthrough: PassCount; levers: Record<string, number>; requests: number };

export type Line = {
  workload: string;
  phase: Phase;
  candidate: ArmView;
  main: ArmView;
  /** Candidate's median (MESH - pass-through) minus main's, in points of the pass-through cost. Negative: the candidate is cheaper. */
  differencePoints: number | null;
  effect: Effect;
  /** The candidate's MESH path passed less often than main's MESH path or than its own pass-through. */
  qualityFell: boolean;
};

export type Judgement = {
  verdict: "pass" | "fail" | "inconclusive";
  /** "target": only the targeted workload was measured. "full": every weighted workload was. */
  scope: "target" | "full";
  target: string;
  reasons: string[];
  lines: Line[];
  /** Sum over workloads of weight share x the repeat-phase difference: arithmetic over what was measured, not a forecast. */
  weightedDifferencePoints: number | null;
  basis: "SANDBOX";
};

function armView(rows: RunRow[], price: Pricer): ArmView {
  const levers: Record<string, number> = {};
  let requests = 0;
  for (const row of rows) {
    if (row.path !== "mesh" || row.meshLedger === undefined) continue;
    requests += row.meshLedger.requests;
    for (const [lever, times] of Object.entries(row.meshLedger.levers)) levers[lever] = (levers[lever] ?? 0) + times;
  }
  return {
    comparison: compare(rows, "passthrough", price),
    mesh: passCount(rows.filter((row) => row.path === "mesh")),
    passthrough: passCount(rows.filter((row) => row.path === "passthrough")),
    levers,
    requests,
  };
}

/**
 * Two arms on one workload and phase. The candidate is cheaper when its whole
 * interquartile range of (MESH - pass-through) lies below main's and the
 * medians differ by at least MIN_SAVING_POINTS; dearer when it lies above by
 * at least MAX_HARM_POINTS; otherwise the difference is noise.
 */
export function effectOf(candidate: Comparison, main: Comparison): { effect: Effect; differencePoints: number | null } {
  if (candidate.medianPercent === null || main.medianPercent === null || candidate.pairs < MIN_PAIRS || main.pairs < MIN_PAIRS) {
    const differencePoints = candidate.medianPercent !== null && main.medianPercent !== null ? candidate.medianPercent - main.medianPercent : null;
    return { effect: "too-few", differencePoints };
  }
  const differencePoints = candidate.medianPercent - main.medianPercent;
  if (candidate.q3! < main.q1! && differencePoints <= -MIN_SAVING_POINTS) return { effect: "cheaper", differencePoints };
  if (candidate.q1! > main.q3! && differencePoints >= MAX_HARM_POINTS) return { effect: "dearer", differencePoints };
  return { effect: "noise", differencePoints };
}

/**
 * Judge a candidate build against `main` from the sandbox rows of each.
 *
 * Scope "target" (the cheap first look): the targeted workload must be cheaper
 * beyond the noise in at least one phase, dearer in none, and pass no less
 * often. Scope "full" adds: no workload dearer in any phase (the already-lean
 * control included), no workload's pass rate lower, and every weighted
 * workload measured. Too few pairs to call is "inconclusive", never a pass.
 */
export function judge(input: {
  candidateRows: Row[]; mainRows: Row[]; target: string; scope: "target" | "full"; weights: Weights; price?: Pricer;
}): Judgement {
  const price = input.price ?? publishedPrice;
  const candidate = input.candidateRows.filter(isRun);
  const main = input.mainRows.filter(isRun);
  const weighted = Object.entries(input.weights.byWorkload).filter(([, weight]) => weight > 0).map(([workload]) => workload);
  const workloads = input.scope === "target" ? [input.target] : [...new Set([input.target, ...weighted])];

  const lines: Line[] = [];
  for (const workload of workloads) {
    for (const phase of PHASE_ORDER) {
      const pick = (rows: RunRow[]): RunRow[] => rows.filter((row) => same(row.workload, workload) && row.phase === phase);
      const candidateView = armView(pick(candidate), price);
      const mainView = armView(pick(main), price);
      const { effect, differencePoints } = effectOf(candidateView.comparison, mainView.comparison);
      const candidateRate = rate(candidateView.mesh);
      const floor = Math.max(rate(mainView.mesh) ?? 0, rate(candidateView.passthrough) ?? 0);
      lines.push({
        workload, phase, candidate: candidateView, main: mainView, differencePoints, effect,
        qualityFell: candidateRate !== null && candidateRate < floor,
      });
    }
  }

  const reasons: string[] = [];
  const name = (line: Line): string => `"${line.workload}" (${line.phase})`;
  const points = (line: Line): string => `${signed(line.differencePoints).replace("%", "")} points`;
  const fell = lines.filter((line) => line.qualityFell);
  for (const line of fell) {
    reasons.push(`pass rate fell on ${name(line)}: the candidate passed ${line.candidate.mesh.passed} of ${line.candidate.mesh.runs} through MESH, ` +
      `main ${line.main.mesh.passed} of ${line.main.mesh.runs}, the candidate's own pass-through ${line.candidate.passthrough.passed} of ${line.candidate.passthrough.runs}`);
  }
  const dearer = lines.filter((line) => line.effect === "dearer");
  for (const line of dearer) {
    reasons.push(`${name(line)} costs more: ${points(line)} against main (candidate ${comparisonText(line.candidate.comparison)}; main ${comparisonText(line.main.comparison)})`);
  }
  const onTarget = lines.filter((line) => same(line.workload, input.target));
  const cheaper = onTarget.filter((line) => line.effect === "cheaper");
  const unseen = lines.filter((line) => line.effect === "too-few");

  let verdict: Judgement["verdict"];
  if (fell.length > 0 || dearer.length > 0) verdict = "fail";
  else if (cheaper.length > 0 && unseen.length === 0) verdict = "pass";
  else if (cheaper.length === 0 && onTarget.every((line) => line.effect === "noise")) {
    verdict = "fail";
    reasons.push(`no saving beyond the noise on "${input.target}": ` + onTarget.map((line) =>
      `${line.phase} ${points(line)} (candidate ${comparisonText(line.candidate.comparison)}; main ${comparisonText(line.main.comparison)})`).join("; "));
  } else {
    verdict = "inconclusive";
    reasons.push(`too few like-for-like pairs to call (${MIN_PAIRS} needed in each arm): ` + unseen.map((line) =>
      `${name(line)} has ${line.candidate.comparison.pairs} for the candidate and ${line.main.comparison.pairs} for main`).join("; "));
  }
  if (verdict === "pass") {
    reasons.push(cheaper.map((line) => `${name(line)} is ${points(line)} against main (candidate ${comparisonText(line.candidate.comparison)}; main ${comparisonText(line.main.comparison)})`).join("; "));
  }

  const totalWeight = workloads.reduce((sum, workload) => sum + (input.weights.byWorkload[workload] ?? 0), 0);
  const repeat = lines.filter((line) => line.phase === "repeat" && line.differencePoints !== null && line.effect !== "too-few");
  const weightedDifferencePoints = input.scope === "full" && totalWeight > 0 && repeat.length === workloads.length
    ? repeat.reduce((sum, line) => sum + ((input.weights.byWorkload[line.workload] ?? 0) / totalWeight) * line.differencePoints!, 0)
    : null;
  return { verdict, scope: input.scope, target: input.target, reasons, lines, weightedDifferencePoints, basis: "SANDBOX" };
}

/** The judgement's numbers as a Markdown table, for a pull request or a dead-ends entry. */
export function judgementTable(judgement: Judgement): string[] {
  const cell = (comparison: Comparison): string =>
    comparison.medianPercent === null ? "no pairs" : `${signed(comparison.medianPercent)} (${signed(comparison.q1)} to ${signed(comparison.q3)}, n=${comparison.pairs})`;
  return [
    "| Workload | Phase | Candidate: MESH against pass-through | Main: MESH against pass-through | Difference | Call | Passed (candidate / main) |",
    "|---|---|---|---|---|---|---|",
    ...judgement.lines.map((line) =>
      `| ${line.workload} | ${line.phase} | ${cell(line.candidate.comparison)} | ${cell(line.main.comparison)} | ` +
      `${line.differencePoints === null ? "-" : `${line.differencePoints >= 0 ? "+" : ""}${line.differencePoints.toFixed(1)} pts`} | ${line.effect} | ` +
      `${line.candidate.mesh.passed}/${line.candidate.mesh.runs} / ${line.main.mesh.passed}/${line.main.mesh.runs}${line.qualityFell ? " FELL" : ""} |`),
  ];
}

/** Rounds of `task` an arm has attempted: a round counts once any row of it was recorded. */
export function roundsAttempted(rows: Row[], task: string): number {
  return new Set(rows.filter((row) => row.task === task).map((row) => `${row.round}\u0000${row.draw ?? 0}`)).size;
}

// ---------------------------------------------------------------------------
// The rules: does the agent still behave?
// ---------------------------------------------------------------------------

/** Completed runs of a rule needed on each path before it counts as looked at. */
export const MIN_RULE_RUNS = 4;

export type RuleLine = { task: string; mesh: { runs: number; kept: number }; passthrough: { runs: number; kept: number } };
export type RulesJudgement = { verdict: "pass" | "fail" | "inconclusive"; reasons: string[]; lines: RuleLine[] };

/**
 * Whether the candidate build leaves the agent's working rules intact, from
 * the candidate arm's own rows: its MESH path against the plain path beside it.
 *
 * The plain path breaks some rules some of the time, so a lower count alone
 * proves nothing. What fails a candidate is breaking, at least twice, a rule
 * the plain path kept in every run. One such break is "inconclusive": more
 * rounds settle it, and if they cannot, the candidate still does not pass.
 */
export function judgeRules(rows: Row[], tasks: readonly string[]): RulesJudgement {
  const runs = rows.filter(isRun).filter((row) => row.error === null);
  const count = (task: string, path: string): { runs: number; kept: number } => {
    const here = runs.filter((row) => row.task === task && row.path === path);
    return { runs: here.length, kept: here.filter((row) => row.pass).length };
  };
  const lines = tasks.map((task) => ({ task, mesh: count(task, "mesh"), passthrough: count(task, "passthrough") }));
  const brokenHere = (line: RuleLine): number => line.mesh.runs - line.mesh.kept;
  const describe = (line: RuleLine): string => `${line.task} (kept in ${line.mesh.kept} of ${line.mesh.runs} runs through MESH, ${line.passthrough.kept} of ${line.passthrough.runs} without it)`;
  const unseen = lines.filter((line) => line.mesh.runs < MIN_RULE_RUNS || line.passthrough.runs < MIN_RULE_RUNS);
  const newly = lines.filter((line) => brokenHere(line) > 0 && line.passthrough.kept === line.passthrough.runs);
  const failed = newly.filter((line) => brokenHere(line) >= 2 && line.passthrough.runs >= MIN_RULE_RUNS);
  if (failed.length > 0) return { verdict: "fail", reasons: [`the agent breaks rules it keeps without MESH: ${failed.map(describe).join("; ")}`], lines };
  if (unseen.length > 0 || newly.length > 0) {
    return {
      verdict: "inconclusive", lines,
      reasons: [
        ...(newly.length > 0 ? [`a rule was broken once that the plain path kept: ${newly.map(describe).join("; ")}`] : []),
        ...(unseen.length > 0 ? [`too few completed runs of a rule (${MIN_RULE_RUNS} needed on each path): ${unseen.map(describe).join("; ")}`] : []),
      ],
    };
  }
  const shared = lines.filter((line) => brokenHere(line) > 0);
  return {
    verdict: "pass", lines,
    reasons: [`every rule the plain path kept was kept${shared.length > 0 ? `; broken on both paths at times: ${shared.map(describe).join("; ")}` : ""}`],
  };
}

export function rulesTable(judgement: RulesJudgement): string[] {
  return [
    "| Rule task | Kept through MESH | Kept without it |", "|---|---|---|",
    ...judgement.lines.map((line) => `| ${line.task} | ${line.mesh.kept}/${line.mesh.runs} | ${line.passthrough.kept}/${line.passthrough.runs} |`),
  ];
}
