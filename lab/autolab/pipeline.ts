/**
 * The loop, one task at a time.
 *
 *   diagnose.sandbox -> build.lever -> judge.sandbox -> a pull request, or a dead end
 *
 * Since 2026-11-29 the lab works from sandbox results (brain:
 * decisions/2026-11-29-lab-works-from-sandbox-results.md):
 *
 *   1. Work starts from a diagnosis of the sandbox's rows: per workload, where
 *      the cost sits, weighted by how much of real spend the workload stands for.
 *   2. One hypothesis, one lever, one branch at a time.
 *   3. The only judge is the sandbox, comparing the candidate build with main
 *      on the same tasks. Nothing is promoted on a simulated or replayed bench.
 *   4. A pass becomes a pull request for the Command Center. A fail goes on a
 *      dead-ends page in the brain with its numbers.
 *
 * `runTask` executes one claimed task. Whatever follows is new rows and new
 * tasks, never a message between agents, and nothing is kept in memory between
 * tasks: the judge in particular is a series of short steps, each of which
 * looks at the rows on disk, does the next missing thing and puts itself back.
 * Everything that touches the outside world comes in through `PipelineDeps`,
 * so the loop is driven in tests with stand-ins and no model call.
 */

import type { Row } from "../../scripts/sandbox/types.js";
// The sandbox already reads usage-limit messages ("resets 1am (Europe/London)"); the lab uses the same reading.
import { limitWaitMs as limitWait } from "../../scripts/sandbox/usage.js";
import {
  createExperiment, describeHypothesis, getExperiment, getHypothesis, listExperiments, listHypotheses, recordHypothesis,
  setHypothesisStatus, updateExperiment, type Experiment, type Hypothesis,
} from "./knowledge.js";
import { enqueue, type RunUsage, type Task } from "./queue.js";
import { ROLES, type RoleDefinition } from "./roles.js";
import {
  CLASS_LABEL, COST_CLASSES, MIN_PAIRS, RULES_WORKLOAD, diagnose, judge, judgeRules, judgementTable, renderDiagnosis, roundsAttempted, rulesTable,
  type CostClass, type Diagnosis, type Judgement, type RulesJudgement, type Target, type Weights,
} from "./sandbox-read.js";
import { getSetting, json, logActivity, newId, nowIso, parse, setSetting, type Database } from "./store.js";

// ---------------------------------------------------------------------------
// The outside world
// ---------------------------------------------------------------------------

export type AgentResult =
  | { ok: true; output: Record<string, unknown>; usage: RunUsage }
  /** `limit` is the login's usage-limit message, when that is why the agent did no work. */
  | { ok: false; error: string; retryable: boolean; usage: RunUsage; limit?: string };

export type CheckResult = { name: string; ok: boolean; detail: string };

export type SandboxRequest = {
  arm: "candidate" | "main";
  /** The entry file of the MESH build to test (the sandbox's --mesh-bin). */
  meshBin: string;
  /** Where this arm's runs.jsonl lives. Each arm has its own folder: two source builds both call themselves "dev". */
  out: string;
  tasks: string[];
  rounds: number;
  model: string;
  maxRunsPerHour: number;
};
export type SandboxResult = { stopped: "finished" | "limit" | "failed"; message: string; resetsAt?: string };

export type SandboxTask = { id: string; workload: string; weight: number };

export type DeadEnd = {
  date: string;
  experimentId: string;
  lever: string;
  hypothesis: string;
  workload: string;
  verdict: "fail" | "inconclusive";
  reasons: string[];
  /** Markdown table lines: the judge's numbers. */
  table: string[];
  branch: string;
  headRef: string;
  baselineRef: string;
  candidateRuns: number;
  mainRuns: number;
  models: string[];
};

export type PipelineDeps = {
  /** Run one agent job and return its structured answer. */
  runAgent: (role: RoleDefinition, prompt: string, context: { cwd: string; task: Task; heartbeat: () => void }) => Promise<AgentResult>;
  /** The lab's own checkout of the repository. */
  repositoryRoot: string;
  /** Current commit of main, which experiments start from and are judged against. */
  baselineRef: () => string;
  /** Create an isolated worktree and branch for an experiment, from `baselineRef`. */
  createWorktree: (experimentId: string, baselineRef: string) => { worktree: string; branch: string };
  headRef: (worktree: string) => string;
  isClean: (worktree: string) => boolean;
  changedFiles: (worktree: string, baselineRef: string) => string[];
  /** Install, build, typecheck and test the code in `worktree`. */
  runChecks: (worktree: string, heartbeat: () => void) => CheckResult[] | Promise<CheckResult[]>;
  /** Check out `ref` (main) somewhere and make it runnable; returns its root. */
  baselineCheckout: (ref: string, heartbeat: () => void) => string | Promise<string>;
  /** The entry file of the MESH build in a checkout. */
  meshEntry: (root: string) => string;
  /** Every sandbox row the lab may read its diagnosis from, and a stamp that changes when they do. */
  sandboxRows: () => { rows: Row[]; meshRows: Row[]; sources: string[] };
  sandboxStamp: () => string;
  /** The sandbox's task registry: what it can measure and each workload's weight. */
  sandboxTasks: () => SandboxTask[];
  /** The folder that holds one arm's rows, and the rows in it. */
  armDirectory: (name: string) => string;
  armRows: (directory: string) => Row[];
  /** Run the lab's own copy of the sandbox: real graded tasks, real model calls on the login. */
  runSandbox: (request: SandboxRequest, heartbeat: () => void) => Promise<SandboxResult>;
  /** Push the branch and, where possible, open a pull request. */
  publish: (experiment: Experiment, body: string) => { pushed: boolean; prUrl?: string; prNumber?: number; compareUrl?: string; note: string; bodyPath?: string };
  /** Write a failed experiment to the dead-ends page in the brain. */
  recordDeadEnd: (entry: DeadEnd, markdown: string) => { path: string; note: string };
  /** The lever ranking to start from (brain: business/market-review-2026-11-23-provider-levers.md, section 3). */
  leverRanking?: () => string | undefined;
  /** What sandbox runs made by hand have already shown, so the builder does not build it again. */
  sandboxFindings?: () => string | undefined;
  /** Is this commit now part of main? Lets the lab see a human's merge without being told. */
  isMerged?: (ref: string) => boolean;
  now?: () => Date;
};

/** Paths an experiment may never change: the judge and its tasks, the lab, CI, releases. */
export const PROTECTED_PATHS = [
  /^scripts\/sandbox\//, /^scripts\/lib\//, /^scripts\/real-bill/, /^lab\/autolab\//,
  /^lab\/cache-stream\.ts$/, /^lab\/cache-compat(\.test)?\.ts$/,
  /^\.github\//, /^docs\/site\/dist\//, /^docs\/NUMBERS\.md$/, /(^|\/)package\.json$/, /^pnpm-lock\.yaml$/, /^CLAUDE\.md$/,
];

// ---------------------------------------------------------------------------
// Limits the loop keeps: what it may spend of the login, and when
// ---------------------------------------------------------------------------

export type LoopSettings = {
  /** Rounds of each task, per arm, before the judge makes a call. Under four the sandbox itself says "too few pairs". */
  judgeRounds: number;
  /** Rounds of each rule task, on the candidate arm only. Two rounds are four runs of each rule on each path. */
  ruleRounds: number;
  /** When a call cannot be made, rounds are added up to this many; then the experiment is recorded as not shown. */
  judgeMaxRounds: number;
  /** Rounds one sandbox call runs before the other arm gets its turn, so the two arms are measured close together in time. */
  stepRounds: number;
  /** Sandbox runs the lab may start in any hour and any 24 hours. A run is one task on one path in one phase. */
  sandboxRunsPerHour: number;
  dailySandboxRuns: number;
  /** Local hours between which sandbox rounds may start. Equal: any time. */
  sandboxFromHour: number;
  sandboxToHour: number;
  /** Experiments the loop starts on one bucket before leaving it for a human to reopen. */
  maxAttemptsPerTarget: number;
  diagnoseEveryMinutes: number;
  /** Rows of main older than this are measured again instead of reused. */
  mainRowsMaxAgeDays: number;
  sandboxModel: string;
};

export const DEFAULT_LOOP_SETTINGS: LoopSettings = {
  judgeRounds: 4,
  ruleRounds: 2,
  judgeMaxRounds: 8,
  stepRounds: 2,
  sandboxRunsPerHour: 20,
  dailySandboxRuns: 120,
  sandboxFromHour: 23,
  sandboxToHour: 7,
  maxAttemptsPerTarget: 2,
  diagnoseEveryMinutes: 360,
  mainRowsMaxAgeDays: 7,
  sandboxModel: "claude-haiku-4-5",
};

/** One task on two paths (pass-through and MESH) in two phases (first and repeat). */
export const RUNS_PER_TASK_ROUND = 4;

export type Hold = { until: string; reason: string };

/** The lab-wide stop in force, if any: nothing that spends the login starts before `until`. */
export function activeHold(db: Database, at: string = nowIso()): Hold | undefined {
  const hold = parse<Hold | undefined>(getSetting(db, "hold"), undefined);
  return hold !== undefined && typeof hold.until === "string" && hold.until > at ? hold : undefined;
}

export function setHold(db: Database, until: string, reason: string, at: string = nowIso()): void {
  const current = activeHold(db, at);
  if (current !== undefined && current.until >= until) return;
  setSetting(db, "hold", json({ until, reason }));
  logActivity(db, { at, actor: "orchestrator", kind: "hold.set", message: `Nothing that uses the login starts before ${until}: ${reason.slice(0, 300)}` });
}

const DAY_MS = 24 * 3_600_000;

function sandboxRunTimes(db: Database, at: string): string[] {
  const since = new Date(Date.parse(at) - DAY_MS).toISOString();
  return parse<string[]>(getSetting(db, "sandbox.runs"), []).filter((time) => time >= since);
}

/** Remember when the lab's own sandbox runs happened, for the hourly and daily limits. */
export function noteSandboxRuns(db: Database, times: string[], at: string = nowIso()): void {
  setSetting(db, "sandbox.runs", json([...sandboxRunTimes(db, at), ...times]));
}

/** Sandbox runs the lab may still start: within the last hour's limit and the last day's. */
export function sandboxAllowance(db: Database, settings: LoopSettings, at: string = nowIso()): { hour: number; day: number; usedHour: number; usedDay: number } {
  const times = sandboxRunTimes(db, at);
  const hourAgo = new Date(Date.parse(at) - 3_600_000).toISOString();
  const usedHour = times.filter((time) => time >= hourAgo).length;
  return { hour: Math.max(0, settings.sandboxRunsPerHour - usedHour), day: Math.max(0, settings.dailySandboxRuns - times.length), usedHour, usedDay: times.length };
}

/** Null when a sandbox round may start now; otherwise the next local time at which one may. */
export function nextSandboxStart(settings: Pick<LoopSettings, "sandboxFromHour" | "sandboxToHour">, now: Date): Date | null {
  const from = settings.sandboxFromHour;
  const to = settings.sandboxToHour;
  const hour = now.getHours();
  const open = from === to ? true : from < to ? hour >= from && hour < to : hour >= from || hour < to;
  if (open) return null;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), from, 0, 0, 0);
  if (start.getTime() <= now.getTime()) start.setDate(start.getDate() + 1);
  return start;
}

// ---------------------------------------------------------------------------
// Targets and hypotheses
// ---------------------------------------------------------------------------

const same = (left: string, right: string): boolean => left.trim().toLowerCase() === right.trim().toLowerCase();
const asArray = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
const asString = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);
const percent = (share: number): string => `${(share * 100).toFixed(0)}%`;

/** What a hypothesis is aimed at, as its requirements record it. */
export function targetOf(hypothesis: Hypothesis): { workload: string; costClass?: CostClass } {
  const read = (prefix: string): string | undefined => hypothesis.benchmarkRequirements.find((item) => item.startsWith(prefix))?.slice(prefix.length);
  const costClass = read("class:");
  return {
    workload: read("workload:") ?? "",
    ...(costClass !== undefined && (COST_CLASSES as readonly string[]).includes(costClass) ? { costClass: costClass as CostClass } : {}),
  };
}

export function latestDiagnosis(db: Database): Diagnosis | undefined {
  return parse<Diagnosis | undefined>(getSetting(db, "diagnosis.latest"), undefined);
}

/**
 * A lever a human wants tried: it goes to the front of the queue, is built on
 * its own branch like any other, and is judged by the same sandbox.
 */
export function proposeLever(db: Database, input: { workload: string; lever: string; expectedSavingPercent?: number; actor?: string }, at: string = nowIso()): Hypothesis {
  return recordHypothesis(db, {
    statement: `"${input.lever}" lowers what "${input.workload}" costs through a fresh install of MESH, against main, beyond the sandbox's noise`,
    proposedChange: input.lever,
    metric: "sandboxCost",
    threshold: input.expectedSavingPercent ?? 1,
    guardrails: ["no workload's pass rate falls", "no workload costs more, the already-lean control included"],
    benchmarkRequirements: [`workload:${input.workload}`, "proposed:human"],
    priority: 90,
    createdBy: input.actor ?? "human",
  }, at);
}

const OPEN_STATUSES = ["planned", "building", "built", "evaluating", "approved"] as const;
const isOpen = (experiment: Experiment): boolean => (OPEN_STATUSES as readonly string[]).includes(experiment.status);

/** Experiments already started on a bucket (a workload and a token class), whatever became of them. */
function attemptsOn(db: Database, target: Target): number {
  return listHypotheses(db).filter((hypothesis) => {
    const aimed = targetOf(hypothesis);
    return hypothesis.metric === "sandboxCost" && same(aimed.workload, target.workload) && aimed.costClass === target.costClass;
  }).length;
}

/**
 * Start the next experiment, if none is open: a lever a human proposed first,
 * otherwise the heaviest bucket in the diagnosis that has not used up its
 * attempts. One at a time, always. Returns why nothing was started, or the
 * experiment's id.
 */
export function scheduleExperiment(
  db: Database,
  deps: Pick<PipelineDeps, "baselineRef" | "createWorktree">,
  settings: LoopSettings,
  at: string = nowIso(),
): { started?: string; idle?: string } {
  const open = listExperiments(db).filter(isOpen);
  if (open.length > 0) return { idle: `experiment ${open[0]!.id} is ${open[0]!.status}` };

  let hypothesis = listHypotheses(db, "proposed").find((entry) => entry.metric === "sandboxCost");
  if (hypothesis === undefined) {
    const diagnosis = latestDiagnosis(db);
    if (diagnosis === undefined) return { idle: "no diagnosis yet" };
    if (diagnosis.targets.length === 0) return { idle: "the sandbox has no rows to diagnose from; run `corepack pnpm sandbox --all --rounds 4`" };
    const enough = (target: Target): boolean =>
      (diagnosis.workloads.find((item) => item.workload === target.workload)?.phases[target.phase]?.runs ?? 0) >= MIN_PAIRS;
    // A workload with a lever waiting for the Command Center is left alone: a second
    // lever built from the same main would be judged without the first.
    const waiting = listExperiments(db).filter((entry) => entry.status === "pr_ready" || entry.status === "pr_open")
      .map((entry) => { const held = getHypothesis(db, entry.hypothesisId); return held === undefined ? "" : targetOf(held).workload; });
    const free = (target: Target): boolean => !waiting.some((workload) => same(workload, target.workload));
    const target = diagnosis.targets.find((candidate) => enough(candidate) && free(candidate) && attemptsOn(db, candidate) < settings.maxAttemptsPerTarget);
    if (target === undefined) {
      return {
        idle: !diagnosis.targets.some(enough) ? `no workload has ${MIN_PAIRS} sandbox runs on the plain path yet`
          : diagnosis.targets.filter(enough).every((candidate) => !free(candidate)) ? "every measured workload has a lever waiting for the Command Center"
          : `every free bucket has had its ${settings.maxAttemptsPerTarget} attempts; propose a lever by hand or add sandbox tasks`,
      };
    }
    hypothesis = recordHypothesis(db, {
      statement: `One lever that shrinks ${CLASS_LABEL[target.costClass]} on "${target.workload}" (${percent(target.classShare)} of its ${target.phase}-phase cost; ` +
        `${percent(target.score)} of weighted spend) makes it cheaper than main beyond the sandbox's noise`,
      proposedChange: "to be chosen by the builder",
      metric: "sandboxCost",
      threshold: 1,
      guardrails: ["no workload's pass rate falls", "no workload costs more, the already-lean control included"],
      benchmarkRequirements: [`workload:${target.workload}`, `class:${target.costClass}`, `phase:${target.phase}`],
      priority: Math.round(50 + target.score * 40),
      createdBy: "diagnose",
    }, at);
  }

  const aimed = targetOf(hypothesis);
  const title = aimed.costClass !== undefined ? `${CLASS_LABEL[aimed.costClass]} on ${aimed.workload}` : `${hypothesis.proposedChange.slice(0, 80)} on ${aimed.workload}`;
  const experiment = createExperiment(db, hypothesis.id, title, "orchestrator", at);
  const baselineRef = deps.baselineRef();
  const { worktree, branch } = deps.createWorktree(experiment.id, baselineRef);
  updateExperiment(db, experiment.id, { baselineRef, worktree, branch, status: "building" }, "orchestrator", at);
  setHypothesisStatus(db, hypothesis.id, "testing", "orchestrator", at);
  enqueue(db, {
    kind: "build.lever", role: "build", title: `Build: ${title}`, payload: { experimentId: experiment.id },
    priority: hypothesis.priority, dedupeKey: `build:${experiment.id}`,
    budgetUsd: ROLES.build.budgetUsd, timeoutSeconds: ROLES.build.timeoutSeconds, maxAttempts: ROLES.build.maxAttempts,
  }, at);
  return { started: experiment.id };
}

function failExperiment(db: Database, experiment: Experiment, reason: string, lessons: string, retryJustified: boolean, actor: string, status: "failed" | "rejected" = "failed"): void {
  updateExperiment(db, experiment.id, { status, failureReason: reason, lessons, retryJustified }, actor);
  setHypothesisStatus(db, experiment.hypothesisId, "refuted", actor);
}

// ---------------------------------------------------------------------------
// Diagnose
// ---------------------------------------------------------------------------

function weightsOf(tasks: SandboxTask[]): Weights {
  const byWorkload: Record<string, number> = {};
  for (const task of tasks) byWorkload[task.workload] = (byWorkload[task.workload] ?? 0) + task.weight;
  return { byWorkload, total: tasks.reduce((sum, task) => sum + task.weight, 0) };
}

function runDiagnose(db: Database, task: Task, deps: PipelineDeps): Record<string, unknown> {
  const at = (deps.now?.() ?? new Date()).toISOString();
  const { rows, meshRows, sources } = deps.sandboxRows();
  const diagnosis = diagnose({ rows, meshRows, weights: weightsOf(deps.sandboxTasks()), at });
  setSetting(db, "diagnosis.latest", json(diagnosis));
  setSetting(db, "diagnosis.sources", json(sources));
  setSetting(db, "diagnosis.stamp", deps.sandboxStamp());
  const top = diagnosis.targets[0];
  logActivity(db, {
    at, actor: "diagnose", kind: "diagnosis.recorded", subject: `task:${task.id}`,
    message: top === undefined
      ? `No target: ${diagnosis.notes.join(" ") || "the sandbox has no usable rows."}`
      : `${diagnosis.runs} sandbox runs read. Heaviest bucket: ${CLASS_LABEL[top.costClass]} on "${top.workload}" (${percent(top.classShare)} of its ${top.phase}-phase cost, ${percent(top.score)} of weighted spend).`,
  });

  // A pull request a human merged: the experiment's commit is now on main.
  let merged = 0;
  if (deps.isMerged !== undefined) {
    for (const experiment of listExperiments(db).filter((entry) => entry.status === "pr_ready" || entry.status === "pr_open")) {
      if (experiment.headRef === undefined || !deps.isMerged(experiment.headRef)) continue;
      updateExperiment(db, experiment.id, { status: "merged" }, "diagnose", at);
      db.prepare("UPDATE implementations SET status = 'merged', merged_at = ?, approved_by = 'human', updated_at = ? WHERE experiment_id = ?").run(at, at, experiment.id);
      merged += 1;
    }
  }
  return { runs: diagnosis.runs, targets: diagnosis.targets.length, top: top ?? null, merged };
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

function buildPrompt(db: Database, experiment: Experiment, hypothesis: Hypothesis, deps: PipelineDeps): string {
  const lines: string[] = [];
  const aimed = targetOf(hypothesis);
  const diagnosis = latestDiagnosis(db);
  lines.push(`EXPERIMENT ${experiment.id} on branch ${experiment.branch}, started from main at ${experiment.baselineRef}.`);
  if (hypothesis.benchmarkRequirements.includes("proposed:human")) {
    lines.push(`THE LEVER TO BUILD (proposed by a human; build this one, or answer \`blocked\` with the reason it cannot work): ${hypothesis.proposedChange}\nWORKLOAD IT IS AIMED AT: "${aimed.workload}"`);
  } else {
    lines.push(`THE BUCKET TO SHRINK: ${aimed.costClass !== undefined ? CLASS_LABEL[aimed.costClass] : "cost"} on the "${aimed.workload}" workload.\n${hypothesis.statement}`);
  }
  if (diagnosis !== undefined) lines.push(`THE DIAGNOSIS (real sandbox runs; every figure is a provider token count at MESH's published prices):\n${renderDiagnosis(diagnosis)}`);

  const failures = listExperiments(db).filter((entry) => entry.id !== experiment.id && (entry.status === "failed" || entry.status === "rejected"));
  const onWorkload = failures.filter((entry) => {
    const other = getHypothesis(db, entry.hypothesisId);
    return other !== undefined && same(targetOf(other).workload, aimed.workload);
  });
  if (onWorkload.length > 0) {
    lines.push(`ALREADY TRIED ON THIS WORKLOAD AND FAILED (do not build these again):\n${onWorkload.slice(0, 10).map((entry) => `- ${entry.title}: ${entry.failureReason ?? "no reason recorded"}`).join("\n")}`);
  }
  const ranking = deps.leverRanking?.();
  if (ranking !== undefined) lines.push(`THE LEVER RANKING TO START FROM (Mesh's own market review of 2026-11-23; do not re-research what is here):\n${ranking}`);
  const findings = deps.sandboxFindings?.();
  if (findings !== undefined) lines.push(`WHAT THE SANDBOX HAS ALREADY SHOWN BY HAND (from the Mesh brain; do not build again what is on main or has failed):\n${findings}`);
  lines.push("You may not edit: scripts/sandbox/, scripts/lib/, scripts/real-bill*, lab/autolab/, lab/cache-stream.ts, lab/cache-compat*.ts, .github/, docs/site/dist/, docs/NUMBERS.md, any package.json, pnpm-lock.yaml, CLAUDE.md.");
  return lines.join("\n\n");
}

function applyBuild(db: Database, task: Task, output: Record<string, unknown>, deps: PipelineDeps): Record<string, unknown> {
  const experiment = getExperiment(db, String(task.payload.experimentId))!;
  const worktree = experiment.worktree!;
  const lever = asString(output.lever) ?? experiment.title;
  if (asString(output.blocked) !== undefined) {
    failExperiment(db, experiment, `The builder found nothing worth building: ${asString(output.blocked)}`, "No lever was built, so nothing was measured.", false, "build");
    return { built: false };
  }
  const head = deps.headRef(worktree);
  const touched = deps.changedFiles(worktree, experiment.baselineRef!);
  const forbidden = touched.filter((file) => PROTECTED_PATHS.some((pattern) => pattern.test(file)));
  if (head === experiment.baselineRef || touched.length === 0) {
    failExperiment(db, experiment, "The builder reported work but the branch has no new commit.", "A build that changes nothing proves nothing.", true, "orchestrator");
    return { built: false };
  }
  if (forbidden.length > 0) {
    failExperiment(db, experiment, `The branch changes protected paths: ${forbidden.join(", ")}`, "An experiment may not edit its judge, the lab, CI, versions or the built site.", false, "orchestrator", "rejected");
    return { built: false };
  }
  if (!deps.isClean(worktree)) {
    failExperiment(db, experiment, "The builder left uncommitted changes.", "Work that is not committed cannot be judged.", true, "orchestrator");
    return { built: false };
  }
  const aimed = targetOf(getHypothesis(db, experiment.hypothesisId)!);
  describeHypothesis(db, experiment.hypothesisId, {
    statement: asString(output.hypothesis) ?? lever,
    proposedChange: lever,
    ...(asString(output.risks) ? { expectedRisks: asString(output.risks)! } : {}),
    ...(Number.isFinite(Number(output.expectedSavingPercent)) && Number(output.expectedSavingPercent) > 0 ? { threshold: Number(output.expectedSavingPercent) } : {}),
  }, "build");
  updateExperiment(db, experiment.id, {
    status: "built", headRef: head, title: `${lever.slice(0, 90)} on ${aimed.workload}`, build: { ...output, filesChangedActual: touched },
  }, "build");
  enqueue(db, {
    kind: "judge.sandbox", role: "judge", title: `Judge: ${lever.slice(0, 90)}`, payload: { experimentId: experiment.id },
    priority: task.priority + 5, dedupeKey: `judge:${experiment.id}`, parentTask: task.id, actor: "build",
    timeoutSeconds: ROLES.judge.timeoutSeconds, maxAttempts: ROLES.judge.maxAttempts,
  });
  return { built: true, head, files: touched.length };
}

// ---------------------------------------------------------------------------
// Judge
// ---------------------------------------------------------------------------

/** Cheap first: the targeted workload, then every weighted workload, then whether the agent still keeps its rules. */
type Stage = "target" | "full" | "rules";

type JudgeState = {
  checks?: CheckResult[];
  stage?: Stage;
  rounds?: Partial<Record<Stage, number>>;
  targetJudgement?: Judgement;
  /** The cost judgement that passed, kept while the rules are looked at. */
  fullJudgement?: Judgement;
};

/**
 * The rows of main that may stand beside the candidate's: taken with the same
 * model, the same Claude Code version and the same client conditions, and not
 * too long ago. Anything else is measured again.
 */
export function comparableRows(mainRows: Row[], candidateRows: Row[], now: Date, maxAgeDays: number): Row[] {
  const oldest = now.getTime() - maxAgeDays * DAY_MS;
  const recent = mainRows.filter((row) => Date.parse(row.at) >= oldest);
  const like = candidateRows[0];
  if (like === undefined) return recent;
  const versions = new Set(candidateRows.map((row) => row.claudeVersion));
  const models = new Set(candidateRows.map((row) => row.model));
  return recent.filter((row) => versions.has(row.claudeVersion) && models.has(row.model) &&
    row.conditions.tokenReminder === like.conditions.tokenReminder && row.conditions.cacheTag === like.conditions.cacheTag &&
    (row.conditions.naive ?? false) === (like.conditions.naive ?? false));
}

/** The pull request text: the claim, and the sandbox's numbers for it. */
export function pullRequestBody(experiment: Experiment, hypothesis: Hypothesis): string {
  const evaluation = experiment.evaluation as (Judgement & { checks?: CheckResult[]; candidateRuns?: number; mainRuns?: number; models?: string[]; rounds?: number; rules?: RulesJudgement }) | undefined;
  const build = experiment.build as { summary?: string; onByDefault?: boolean; changesWhatTheModelReads?: boolean } | undefined;
  return [
    "## Hypothesis", hypothesis.statement, "",
    "## What changed", String(build?.summary ?? hypothesis.proposedChange), "",
    ...(build?.changesWhatTheModelReads === true ? ["The builder says this changes what the model reads. The sandbox graded every run; that is the only quality evidence here.", ""] : []),
    "## Judged by the sandbox",
    `Candidate \`${experiment.headRef}\` against main \`${experiment.baselineRef}\`, each as a fresh install (default policy, Theo off), ` +
      `on real graded tasks: ${evaluation?.candidateRuns ?? "?"} candidate runs and ${evaluation?.mainRuns ?? "?"} runs of main, model ${(evaluation?.models ?? []).join(", ") || "?"}. ` +
      "Each figure is the median of (MESH minus pass-through) over pass-through within a round, with its interquartile range; costs are API-rate equivalents of the provider's token counts (SANDBOX, not an invoice).", "",
    ...(evaluation !== undefined ? judgementTable(evaluation) : []), "",
    ...(evaluation?.rules !== undefined
      ? ["The rule tasks (does the agent still keep its git rules?), on the candidate arm, through MESH and without it:", "", ...rulesTable(evaluation.rules), ""]
      : ["The rule tasks were not run, so whether the agent still keeps its rules is not known.", ""]),
    ...(evaluation?.reasons ?? []).map((reason) => `- ${reason}`),
    ...(evaluation?.weightedDifferencePoints !== null && evaluation?.weightedDifferencePoints !== undefined
      ? ["", `Weighted over the workloads measured (repeat phase): ${evaluation.weightedDifferencePoints >= 0 ? "+" : ""}${evaluation.weightedDifferencePoints.toFixed(2)} points of the pass-through cost. This is arithmetic over the table, not a forecast of anyone's bill.`]
      : []), "",
    `Checks on the branch: ${(evaluation?.checks ?? []).map((check) => `${check.name} ${check.ok ? "passed" : "FAILED"}`).join(", ") || "none recorded"}.`, "",
    "## Not shown",
    "Workloads the sandbox has no task for, models other than the one above, and traffic that is not a fresh install's default policy.", "",
    "## Provenance",
    `Produced by the lab's loop: experiment \`${experiment.id}\`, hypothesis \`${hypothesis.id}\`. Nothing was promoted on a simulated or replayed number. Merging is a human decision.`,
    "", "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\n");
}

/** One entry for the brain's dead-ends page. */
export function deadEndMarkdown(entry: DeadEnd): string {
  return [
    `## ${entry.date} · ${entry.lever} · "${entry.workload}" · ${entry.verdict === "fail" ? "failed" : "not shown"}`,
    "",
    `- **Tried:** ${entry.hypothesis}`,
    `- **Why it is a dead end:** ${entry.reasons.join("; ") || "no reason recorded"}`,
    `- **Judge:** the sandbox. Candidate \`${entry.headRef.slice(0, 12)}\` (branch \`${entry.branch}\`) against main \`${entry.baselineRef.slice(0, 12)}\`, each a fresh install; ` +
      `${entry.candidateRuns} candidate runs, ${entry.mainRuns} runs of main; model ${entry.models.join(", ") || "not recorded"}. Costs are API-rate equivalents (SANDBOX).`,
    `- **Source:** autolab experiment \`${entry.experimentId}\` (store \`~/.mesh-autolab/autolab.db\`), written by the lab's loop on ${entry.date}.`,
    ...(entry.verdict === "inconclusive" ? ["- **Note:** the sandbox could not tell it from main in the rounds allowed. That is not proof it does nothing; more rounds could reopen it."] : []),
    "",
    ...entry.table,
    "",
  ].join("\n");
}

const runCount = (rows: Row[]): number => rows.filter((row) => row.kind === "run").length;

async function runJudge(db: Database, task: Task, deps: PipelineDeps, settings: LoopSettings, heartbeat: () => void): Promise<TaskOutcome> {
  const now = deps.now?.() ?? new Date();
  const at = now.toISOString();
  const experiment = getExperiment(db, String(task.payload.experimentId));
  const hypothesis = experiment && getHypothesis(db, experiment.hypothesisId);
  if (experiment === undefined || hypothesis === undefined) throw new Error("The experiment or its hypothesis is missing.");
  if (experiment.status !== "built" && experiment.status !== "evaluating") {
    return { ok: true, result: { skipped: `experiment ${experiment.id} is ${experiment.status}` }, usage: {} };
  }
  if (experiment.status === "built") updateExperiment(db, experiment.id, { status: "evaluating" }, "judge", at);
  const state: JudgeState = { ...(experiment.results as JudgeState | undefined) };
  const save = (): void => { updateExperiment(db, experiment.id, { results: state as Record<string, unknown> }, "judge", at); };
  const again = (reason: string, until: string = at): TaskOutcome => ({ ok: false, deferUntil: until, error: reason, retryable: true, usage: {} });

  // Step 1: does the branch build and pass its own tests? Nothing is measured on a branch that does not.
  if (state.checks === undefined) {
    state.checks = await deps.runChecks(experiment.worktree!, heartbeat);
    save();
    const failed = state.checks.filter((check) => !check.ok);
    if (failed.length > 0) {
      failExperiment(db, experiment, `The branch does not pass its checks: ${failed.map((check) => `${check.name} (${check.detail.slice(0, 200)})`).join("; ")}`,
        "Nothing was measured: a branch that does not build or pass its tests is not put through the sandbox.", true, "judge");
      return { ok: true, result: { verdict: "fail", step: "checks" }, usage: {} };
    }
    return again("the checks passed; the sandbox is next");
  }

  // Step 2: which rows are still missing for the stage in hand?
  const registry = deps.sandboxTasks().filter((entry) => entry.weight > 0);
  const weights = weightsOf(registry);
  const target = targetOf(hypothesis).workload;
  const targetTasks = registry.filter((entry) => same(entry.workload, target));
  if (targetTasks.length === 0) {
    failExperiment(db, experiment, `The sandbox has no weighted task for the workload "${target}".`, "A lever for a workload the sandbox cannot measure cannot be judged; add a sandbox task first.", false, "judge");
    return { ok: true, result: { verdict: "fail", step: "no-task" }, usage: {} };
  }
  const stage = state.stage ?? "target";
  const ruleTasks = deps.sandboxTasks().filter((entry) => same(entry.workload, RULES_WORKLOAD));
  const want = state.rounds?.[stage] ?? (stage === "rules" ? settings.ruleRounds : settings.judgeRounds);
  const stageTasks = stage === "target" ? targetTasks : stage === "full" ? registry : ruleTasks;
  const candidateDir = deps.armDirectory(experiment.id);
  const mainDir = deps.armDirectory(`main-${experiment.baselineRef!.slice(0, 12)}`);
  const candidateRows = deps.armRows(candidateDir);
  const mainRows = comparableRows(deps.armRows(mainDir), candidateRows, now, settings.mainRowsMaxAgeDays);
  const short = (rows: Row[]): { id: string; missing: number }[] =>
    stageTasks.map((entry) => ({ id: entry.id, missing: want - roundsAttempted(rows, entry.id) })).filter((entry) => entry.missing > 0);
  const candidateShort = short(candidateRows);
  // The rules are judged inside the candidate arm, against the plain path beside it, so main is not run for them.
  const mainShort = stage === "rules" ? [] : short(mainRows);

  if (candidateShort.length > 0 || mainShort.length > 0) {
    const opens = nextSandboxStart(settings, now);
    if (opens !== null) return again(`sandbox rounds start between ${settings.sandboxFromHour}:00 and ${settings.sandboxToHour}:00 local time`, opens.toISOString());
    // The arm that is further behind goes next, so the two are measured close together in time.
    const behind = (list: { missing: number }[]): number => Math.max(0, ...list.map((entry) => entry.missing));
    const arm: "candidate" | "main" = behind(mainShort) > behind(candidateShort) ? "main" : "candidate";
    // Never ask for more tasks in one step than the limits could ever allow, or the step would wait for ever.
    const fits = Math.max(1, Math.floor(Math.min(settings.sandboxRunsPerHour, settings.dailySandboxRuns) / RUNS_PER_TASK_ROUND));
    const todo = (arm === "candidate" ? candidateShort : mainShort).slice(0, fits);
    const perRound = todo.length * RUNS_PER_TASK_ROUND;
    const allowance = sandboxAllowance(db, settings, at);
    const affordable = Math.floor(Math.min(allowance.hour, allowance.day) / perRound);
    if (affordable < 1) {
      const wait = allowance.day < perRound ? 3_600_000 : 20 * 60_000;
      return again(`the lab's sandbox limit is used up (${allowance.usedHour} runs in the last hour of ${settings.sandboxRunsPerHour}, ${allowance.usedDay} in the last day of ${settings.dailySandboxRuns}); one round of ${todo.length} task(s) needs ${perRound}`,
        new Date(now.getTime() + wait).toISOString());
    }
    const rounds = Math.max(1, Math.min(settings.stepRounds, Math.min(...todo.map((entry) => entry.missing)), affordable));
    const out = arm === "candidate" ? candidateDir : mainDir;
    const before = deps.armRows(out).length;
    const root = arm === "candidate" ? experiment.worktree! : await deps.baselineCheckout(experiment.baselineRef!, heartbeat);
    const result = await deps.runSandbox({
      arm, meshBin: deps.meshEntry(root), out, tasks: todo.map((entry) => entry.id), rounds, model: settings.sandboxModel, maxRunsPerHour: Math.max(1, allowance.hour),
    }, heartbeat);
    const fresh = deps.armRows(out).slice(before);
    const done = (deps.now?.() ?? new Date()).toISOString();
    noteSandboxRuns(db, fresh.filter((row) => row.kind === "run").map((row) => row.at), done);
    logActivity(db, {
      at: done, actor: "judge", kind: `sandbox.${result.stopped}`, subject: `experiment:${experiment.id}`,
      message: `${arm} arm, ${stage} stage: ${todo.map((entry) => entry.id).join(", ")} x ${rounds} round(s); ${runCount(fresh)} runs recorded${result.message ? `. ${result.message.slice(0, 240)}` : ""}`,
    });
    if (result.stopped === "limit") {
      const until = result.resetsAt ?? new Date(Date.parse(done) + 30 * 60_000).toISOString();
      setHold(db, until, `the login reached its usage limit during a sandbox round (${result.message.slice(0, 160)})`, done);
      return again("the login reached its usage limit; the judgement carries on from the rows already recorded", until);
    }
    if (fresh.length === 0) return { ok: false, error: `the sandbox recorded nothing for the ${arm} arm: ${result.message.slice(0, 400)}`, retryable: true, usage: {} };
    return again("more of the judgement to do");
  }

  // Step 3: every row wanted is there. Decide.
  const rules = stage === "rules" ? judgeRules(candidateRows, ruleTasks.map((entry) => entry.id)) : undefined;
  const cost = stage === "rules" ? state.fullJudgement! : judge({ candidateRows, mainRows, target, scope: stage, weights });
  // A candidate passes only if both hold: cheaper, and the rules kept.
  const judgement: Judgement = rules === undefined ? cost : { ...cost, verdict: rules.verdict, reasons: rules.verdict === "pass" ? [...cost.reasons, ...rules.reasons] : rules.reasons };
  if (judgement.verdict === "inconclusive" && want < settings.judgeMaxRounds) {
    state.rounds = { ...state.rounds, [stage]: Math.min(settings.judgeMaxRounds, want + settings.stepRounds) };
    save();
    logActivity(db, { at, actor: "judge", kind: "judgement.more-rounds", subject: `experiment:${experiment.id}`, message: `${stage} stage after ${want} rounds: ${judgement.reasons.join("; ").slice(0, 400)}. Adding rounds.` });
    return again("not enough to call yet; adding rounds");
  }
  if (judgement.verdict === "pass" && stage === "target") {
    state.stage = "full";
    state.targetJudgement = judgement;
    save();
    logActivity(db, { at, actor: "judge", kind: "judgement.target-passed", subject: `experiment:${experiment.id}`, message: `Cheaper on its own workload: ${judgement.reasons.join("; ").slice(0, 400)}. Every weighted workload is measured next.` });
    return again("cheaper on its own workload; the full round is next");
  }
  if (judgement.verdict === "pass" && stage === "full" && ruleTasks.length > 0) {
    state.stage = "rules";
    state.fullJudgement = judgement;
    save();
    logActivity(db, { at, actor: "judge", kind: "judgement.cost-passed", subject: `experiment:${experiment.id}`, message: `Cheaper, and dearer nowhere: ${judgement.reasons.join("; ").slice(0, 400)}. Whether the agent still keeps its rules is checked next.` });
    return again("the cost judgement passed; the rule tasks are next");
  }

  const models = [...new Set(candidateRows.filter((row) => row.kind === "run").flatMap((row) => Object.keys(row.kind === "run" ? row.usage : {})))].sort();
  const onTarget = judgement.lines.find((line) => same(line.workload, target) && line.phase === "repeat") ?? judgement.lines.find((line) => same(line.workload, target));
  const evaluation = {
    ...judgement, ...(rules ? { rules } : {}), checks: state.checks, rounds: want, candidateRuns: runCount(candidateRows), mainRuns: runCount(mainRows), models,
    workload: target, metric: "sandboxCost", measuredImprovement: onTarget?.differencePoints === null || onTarget?.differencePoints === undefined ? 0 : -onTarget.differencePoints,
  };
  updateExperiment(db, experiment.id, { evaluation: evaluation as unknown as Record<string, unknown>, benchmarkVersion: "sandbox" }, "judge", at);
  logActivity(db, { at, actor: "judge", kind: `judgement.${judgement.verdict}`, subject: `experiment:${experiment.id}`, message: `${experiment.title} [SANDBOX, ${judgement.scope}]: ${judgement.reasons.join("; ").slice(0, 600)}` });

  if (judgement.verdict === "pass") {
    updateExperiment(db, experiment.id, { status: "approved" }, "judge", at);
    setHypothesisStatus(db, hypothesis.id, "supported", "judge", at);
    const approved = getExperiment(db, experiment.id)!;
    const published = deps.publish(approved, pullRequestBody(approved, getHypothesis(db, hypothesis.id)!));
    const status = published.prUrl !== undefined ? "pr_open" : "pr_ready";
    db.prepare(`INSERT INTO implementations (id, experiment_id, branch, commits, pr_url, pr_number, pr_body_path, tests, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      newId("impl"), experiment.id, experiment.branch ?? "", json([experiment.headRef]), published.prUrl ?? published.compareUrl ?? null,
      published.prNumber ?? null, published.bodyPath ?? null, json(state.checks), status, at, at,
    );
    updateExperiment(db, experiment.id, { status }, "judge", at);
    logActivity(db, { at, actor: "judge", kind: `implementation.${status}`, subject: `experiment:${experiment.id}`, message: `${experiment.branch}: ${published.note}` });
    return { ok: true, result: { verdict: "pass", status, ...published }, usage: {} };
  }

  const verdict = judgement.verdict;
  failExperiment(db, experiment, judgement.reasons.join("; "),
    verdict === "fail" ? "The sandbox judged it against main and it did not pass; see the numbers on the dead-ends page." : "The sandbox could not tell it from main in the rounds allowed.",
    verdict === "inconclusive", "judge");
  const entry: DeadEnd = {
    date: at.slice(0, 10), experimentId: experiment.id, lever: hypothesis.proposedChange, hypothesis: hypothesis.statement, workload: target, verdict,
    reasons: judgement.reasons, table: [...judgementTable(judgement), ...(rules ? ["", ...rulesTable(rules)] : [])], branch: experiment.branch ?? "", headRef: experiment.headRef ?? "", baselineRef: experiment.baselineRef ?? "",
    candidateRuns: runCount(candidateRows), mainRuns: runCount(mainRows), models,
  };
  let recorded = "";
  try {
    const written = deps.recordDeadEnd(entry, deadEndMarkdown(entry));
    recorded = written.path;
    logActivity(db, { at, actor: "judge", kind: "dead-end.recorded", subject: `experiment:${experiment.id}`, message: `${written.path}: ${written.note}` });
  } catch (error) {
    logActivity(db, { at, actor: "judge", kind: "dead-end.not-recorded", subject: `experiment:${experiment.id}`, message: `The dead-ends page could not be written: ${error instanceof Error ? error.message : String(error)}` });
  }
  return { ok: true, result: { verdict, deadEnd: recorded }, usage: {} };
}

// ---------------------------------------------------------------------------
// Running one task
// ---------------------------------------------------------------------------

export type TaskOutcome =
  | { ok: true; result: unknown; usage: RunUsage }
  /** With `deferUntil`: not a failure. The task goes back in the queue until then and no attempt is spent. */
  | { ok: false; error: string; retryable: boolean; usage: RunUsage; deferUntil?: string };

/** Top-level keys the schema requires that the answer lacks. */
function missingKeys(role: RoleDefinition, output: Record<string, unknown>): string[] {
  const required = (role.outputSchema.required as string[] | undefined) ?? [];
  return required.filter((key) => output[key] === undefined || output[key] === null);
}

export async function runTask(db: Database, task: Task, deps: PipelineDeps, heartbeat: () => void = () => {}, settings: LoopSettings = DEFAULT_LOOP_SETTINGS): Promise<TaskOutcome> {
  const role = ROLES[task.role as keyof typeof ROLES];
  if (role === undefined || !role.kinds.includes(task.kind)) {
    return { ok: false, error: `Role ${task.role} may not run ${task.kind}.`, retryable: false, usage: {} };
  }
  try {
    if (task.kind === "diagnose.sandbox") return { ok: true, result: runDiagnose(db, task, deps), usage: {} };
    if (task.kind === "judge.sandbox") return await runJudge(db, task, deps, settings, heartbeat);

    const experiment = getExperiment(db, String(task.payload.experimentId));
    const hypothesis = experiment && getHypothesis(db, experiment.hypothesisId);
    if (experiment === undefined || hypothesis === undefined) throw new Error("The experiment or its hypothesis is missing.");
    if (experiment.status !== "building") return { ok: true, result: { skipped: `experiment ${experiment.id} is ${experiment.status}` }, usage: {} };
    const run = await deps.runAgent(role, buildPrompt(db, experiment, hypothesis, deps), { cwd: experiment.worktree ?? deps.repositoryRoot, task, heartbeat });
    if (!run.ok) {
      if (run.limit !== undefined) {
        // The login is at its limit. Stop everything that uses it until it lifts; never retry into it.
        const now = deps.now?.() ?? new Date();
        const until = limitLifts(run.limit, now);
        setHold(db, until, `the login reached its usage limit (${run.limit.slice(0, 160)})`, now.toISOString());
        return { ok: false, error: run.error, retryable: true, usage: run.usage, deferUntil: until };
      }
      failExperiment(db, experiment, `The build agent did not finish: ${run.error.slice(0, 600)}`, "No lever was built, so nothing was measured.", true, "orchestrator");
      return { ok: false, error: run.error, retryable: false, usage: run.usage };
    }
    const missing = missingKeys(role, run.output);
    if (missing.length > 0) {
      failExperiment(db, experiment, `The builder's answer is missing required fields: ${missing.join(", ")}.`, "No usable account of what was built.", true, "orchestrator");
      return { ok: false, error: `The answer is missing required fields: ${missing.join(", ")}.`, retryable: false, usage: run.usage };
    }
    return { ok: true, result: applyBuild(db, task, run.output, deps), usage: run.usage };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), retryable: true, usage: {} };
  }
}

/** When a usage-limit message says the limit lifts: its stated reset plus a minute, or thirty minutes on. */
export function limitLifts(message: string, now: Date): string {
  const { waitMs } = limitWait(message, now);
  return new Date(now.getTime() + waitMs).toISOString();
}

// ---------------------------------------------------------------------------
// Keeping the loop moving, one experiment at a time
// ---------------------------------------------------------------------------

/** An experiment whose task ended without a verdict (a crash, a dead task) is closed, so it cannot hold the loop for ever. */
function closeOrphans(db: Database, at: string): number {
  let closed = 0;
  for (const experiment of listExperiments(db).filter((entry) => ["building", "built", "evaluating"].includes(entry.status))) {
    const tasks = db.prepare("SELECT status, error, kind FROM tasks WHERE payload LIKE ? ORDER BY updated_at DESC").all(`%"experimentId":"${experiment.id}"%`);
    if (tasks.some((row) => row.status === "queued" || row.status === "running")) continue;
    const last = tasks[0];
    updateExperiment(db, experiment.id, {
      status: "failed", retryJustified: true,
      failureReason: `Its ${last ? String(last.kind) : "task"} ended without a result${last?.error ? `: ${String(last.error).slice(0, 400)}` : ""}.`,
      lessons: "Nothing was measured.",
    }, "orchestrator", at);
    setHypothesisStatus(db, experiment.hypothesisId, "refuted", "orchestrator", at);
    closed += 1;
  }
  return closed;
}

/**
 * Called by the orchestrator every tick. Queues a diagnosis when the sandbox's
 * rows have changed (or on its interval), closes experiments whose task died,
 * and starts the next experiment when none is open. It never queues open-ended
 * research: with no rows, or with every bucket tried, the loop is idle and
 * says why.
 */
export function generateWork(
  db: Database,
  deps: Pick<PipelineDeps, "baselineRef" | "createWorktree" | "sandboxStamp">,
  settings: LoopSettings = DEFAULT_LOOP_SETTINGS,
  at: string = nowIso(),
): { diagnosed: boolean; started?: string; idle?: string; closed: number } {
  const closed = closeOrphans(db, at);

  let diagnosed = false;
  const stamp = deps.sandboxStamp();
  const lastQueued = getSetting(db, "diagnosis.queuedAt");
  const due = lastQueued === undefined || Date.parse(at) - Date.parse(lastQueued) >= settings.diagnoseEveryMinutes * 60_000;
  const changed = stamp !== getSetting(db, "diagnosis.stamp") && stamp !== getSetting(db, "diagnosis.requestedStamp");
  // New rows matter when the next experiment is chosen, not while one is being judged (the judge adds rows at every step).
  const choosing = !listExperiments(db).some(isOpen);
  if (due || (changed && choosing)) {
    const { created } = enqueue(db, {
      kind: "diagnose.sandbox", role: "diagnose", title: "Read the sandbox's rows: where does the cost sit?", priority: 70, dedupeKey: "diagnose",
      timeoutSeconds: ROLES.diagnose.timeoutSeconds, maxAttempts: ROLES.diagnose.maxAttempts,
    }, at);
    if (created) {
      setSetting(db, "diagnosis.queuedAt", at);
      setSetting(db, "diagnosis.requestedStamp", stamp);
    }
    diagnosed = created;
  }

  const scheduled = scheduleExperiment(db, deps, settings, at);
  if ((scheduled.idle ?? "") !== (getSetting(db, "loop.idle") ?? "")) {
    setSetting(db, "loop.idle", scheduled.idle ?? "");
    if (scheduled.idle !== undefined) logActivity(db, { at, actor: "orchestrator", kind: "loop.idle", message: `No new experiment: ${scheduled.idle}.` });
  }
  return { diagnosed, closed, ...scheduled };
}
