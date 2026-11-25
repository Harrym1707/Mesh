/**
 * The improvement loop, one task at a time.
 *
 *   scout.discover -> research.investigate -> design.hypothesise
 *     -> build.implement -> evaluate.benchmark -> redteam.review -> pr.prepare
 *   maintain.monitor runs on a schedule and feeds the Scout.
 *
 * `runTask` executes one claimed task. For a thinking role it assembles the
 * prompt (always including what the lab already knows), runs the agent, checks
 * the answer, and writes the result into the store. Whatever follows is not a
 * message to another agent: it is new rows and new tasks. Nothing here keeps
 * state in memory between tasks.
 *
 * Everything that touches the outside world (running an agent, git, the
 * benchmark, a pull request) comes in through `PipelineDeps`, so the whole loop
 * can be driven in tests with stand-ins and in production with the real thing.
 */

import {
  createExperiment, getExperiment, getFinding, getHypothesis, hypothesisProblems, listExperiments, listFindings,
  listHypotheses, recallText, recordFinding, recordHypothesis, setHypothesisStatus, updateExperiment, updateFinding,
  type Evidence, type Experiment, type Hypothesis, type Source,
} from "./knowledge.js";
import { BENCH_WORKLOAD_IDS } from "./bench-workloads.js";
import { enqueue, type RunUsage, type Task } from "./queue.js";
import { ROLES, type RoleDefinition } from "./roles.js";
import { getSetting, json, logActivity, newId, nowIso, setSetting, type Database } from "./store.js";

// ---------------------------------------------------------------------------
// The outside world
// ---------------------------------------------------------------------------

export type AgentResult = { ok: true; output: Record<string, unknown>; usage: RunUsage } | { ok: false; error: string; retryable: boolean; usage: RunUsage };

export type BenchmarkWorkloadResult = {
  workload: string;
  tasks: number;
  apiCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Billed cost in base-input-token units, cache rules applied. */
  costUnits: number;
  cacheReadShare: number;
  /** Every reduced turn is still an exact prefix of the next wherever the provider caches. */
  cacheSafe: boolean;
  errorRate: number;
  retryRate: number;
};
export type BenchmarkResult = { version: string; basis: "SIMULATOR" | "LIVE"; gitRef: string; workloads: BenchmarkWorkloadResult[] };

export type CheckResult = { name: string; ok: boolean; detail: string };

export type PipelineDeps = {
  /** Run one agent job and return its structured answer. */
  runAgent: (role: RoleDefinition, prompt: string, context: { cwd: string; task: Task; heartbeat: () => void }) => Promise<AgentResult>;
  /** The lab's own checkout of the repository (read-only for agents). */
  repositoryRoot: string;
  /** Current commit of the branch experiments start from. */
  baselineRef: () => string;
  /** Create an isolated worktree and branch for an experiment, from `baselineRef`. */
  createWorktree: (experimentId: string, baselineRef: string) => { worktree: string; branch: string };
  headRef: (worktree: string) => string;
  isClean: (worktree: string) => boolean;
  changedFiles: (worktree: string, baselineRef: string) => string[];
  diff: (worktree: string, baselineRef: string) => string;
  /** Install, build, typecheck and test the code in `worktree`. */
  runChecks: (worktree: string, heartbeat: () => void) => CheckResult[] | Promise<CheckResult[]>;
  /** Run the lab's OWN benchmark against the code in `root` (the baseline checkout or an experiment worktree). */
  runBenchmark: (root: string, config: Record<string, unknown> | undefined, heartbeat: () => void) => BenchmarkResult | Promise<BenchmarkResult>;
  /** Check out `ref` somewhere to measure the baseline; returns its root. */
  baselineCheckout: (ref: string, heartbeat: () => void) => string | Promise<string>;
  /** Push the branch and, where possible, open a pull request. */
  publish: (experiment: Experiment, body: string) => { pushed: boolean; prUrl?: string; prNumber?: number; compareUrl?: string; note: string; bodyPath?: string };
  /** Content-blind production signals, when any exist. */
  productionSignals?: () => { requests: number; failureRate: number; retryRate: number; cacheReadShare: number } | undefined;
  /** Is this commit now part of the main branch? Lets the Maintainer see a human's merge without being told. */
  isMerged?: (ref: string) => boolean;
};

export const BENCHMARK_METRICS = ["billedCostPerTask", "inputTokensPerTask", "outputTokensPerTask", "apiCallsPerTask", "cacheReadShare"] as const;
export type BenchmarkMetric = (typeof BENCHMARK_METRICS)[number];

/** Paths an experiment may never change: the benchmark and its data, CI, releases. */
export const PROTECTED_PATHS = [
  /^lab\/autolab\//, /^lab\/cache-stream\.ts$/, /^lab\/cache-compat(\.test)?\.ts$/, /^lab\/agent-tasks(\/|\.ts$)/,
  /^\.github\//, /^docs\/site\/dist\//, /^docs\/NUMBERS\.md$/, /(^|\/)package\.json$/, /^pnpm-lock\.yaml$/, /^CLAUDE\.md$/,
];

/** Where the Scout looks, in rotation. The Scout's own "next areas" are added as it finds them. */
export const FOCUS_AREAS = [
  "prompt-cache hit rate for agent loops: breakpoint placement, cache lifetime choice, keeping dynamic content out of the prefix",
  "multi-agent fan-out and parallel tool calls: cache races, shared prefixes, serialising the first call",
  "tool and MCP overhead: tool-definition size, tool search, deferred loading, unused tools",
  "provider pricing mechanics that change the bill without changing the answer: batch and flex tiers, long-context surcharges, cache read and write rates",
  "context growth in long agent sessions: what can be removed or summarised without breaking the prompt cache",
  "retries, duplicate requests and failed calls: detecting and avoiding paid waste",
  "output-side cost: effort and verbosity controls, structured outputs, stop conditions",
  "model routing for agent sub-tasks: when a cheaper model completes the task",
  "retrieval-augmented workloads: repeated chunks, chunk ordering for cache reuse",
  "measurement: benchmarks and methods for cost per successful agent task",
];

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function promptFor(db: Database, task: Task): string {
  const lines: string[] = [];
  const say = (text: string): void => { lines.push(text); };
  switch (task.kind) {
    case "scout.discover": {
      const area = String(task.payload.focus ?? FOCUS_AREAS[0]);
      say(`FOCUS AREA: ${area}`);
      if (task.payload.signal) say(`A SIGNAL FROM THE LAB'S OWN MEASUREMENTS: ${String(task.payload.signal)}`);
      say(recallText(db, area, 12));
      const known = listFindings(db).slice(0, 40).map((finding) => `- ${finding.topic} (${finding.status})`);
      if (known.length > 0) say(`Every topic the lab already holds (do not return these again):\n${known.join("\n")}`);
      break;
    }
    case "research.investigate": {
      const finding = getFinding(db, String(task.payload.findingId));
      if (finding === undefined) throw new Error(`No finding ${String(task.payload.findingId)}.`);
      say(`FINDING TO INVESTIGATE (${finding.id})\nTopic: ${finding.topic}\nDescription: ${finding.description}\nProblem: ${finding.problem ?? "not stated"}\nTechnique: ${finding.technique ?? "not stated"}`);
      say(`The Scout's sources:\n${finding.sources.map((source) => `- ${source.title}${source.url ? ` ${source.url}` : ""}`).join("\n") || "- none"}`);
      say(recallText(db, `${finding.topic} ${finding.description}`, 10));
      break;
    }
    case "design.hypothesise": {
      const finding = getFinding(db, String(task.payload.findingId));
      if (finding === undefined) throw new Error(`No finding ${String(task.payload.findingId)}.`);
      say(`CREDIBLE FINDING (${finding.id})\nTopic: ${finding.topic}\nProblem: ${finding.problem ?? ""}\nTechnique: ${finding.technique ?? ""}\nLimitations: ${finding.limitations ?? "none recorded"}`);
      say(`Evidence:\n${finding.evidence.map((item) => `- [${item.basis}] ${item.claim}`).join("\n") || "- none"}`);
      say(`The Researcher's recommended experiments:\n${finding.recommendedExperiments.map((item) => `- ${item}`).join("\n") || "- none"}`);
      say(`BENCHMARK METRICS YOU MAY USE: ${BENCHMARK_METRICS.join(", ")} (cacheReadShare is a share from 0 to 1, higher is better; the others are per task, lower is better; thresholds are percent improvement, or percentage points for cacheReadShare).`);
      say(`BENCHMARK WORKLOADS (defined in lab/autolab/bench-workloads.ts): ${BENCH_WORKLOAD_IDS.join(", ")}. Use one workload id, or "all".`);
      say(recallText(db, `${finding.topic} ${finding.technique ?? ""}`, 10));
      break;
    }
    case "build.implement": {
      const experiment = getExperiment(db, String(task.payload.experimentId));
      const hypothesis = experiment && getHypothesis(db, experiment.hypothesisId);
      if (experiment === undefined || hypothesis === undefined) throw new Error("The experiment or its hypothesis is missing.");
      say(`EXPERIMENT ${experiment.id} on branch ${experiment.branch}\nHYPOTHESIS: ${hypothesis.statement}\nPROPOSED CHANGE: ${hypothesis.proposedChange}`);
      say(`It will be judged on: ${hypothesis.metric}, improvement of at least ${hypothesis.threshold}. Guardrails: ${hypothesis.guardrails.join("; ")}.`);
      say(`You may not edit: lab/autolab/, lab/cache-stream.ts, lab/cache-compat*.ts, lab/agent-tasks*, .github/, docs/site/dist/, docs/NUMBERS.md, any package.json, pnpm-lock.yaml, CLAUDE.md.`);
      say(recallText(db, `${hypothesis.statement} ${hypothesis.proposedChange}`, 10));
      break;
    }
    case "redteam.review": {
      const experiment = getExperiment(db, String(task.payload.experimentId));
      const hypothesis = experiment && getHypothesis(db, experiment.hypothesisId);
      if (experiment === undefined || hypothesis === undefined) throw new Error("The experiment or its hypothesis is missing.");
      say(`EXPERIMENT ${experiment.id}\nHYPOTHESIS: ${hypothesis.statement}\nGUARDRAILS: ${hypothesis.guardrails.join("; ")}`);
      say(`THE EVALUATOR'S MEASUREMENTS (its own, not the Builder's):\n${JSON.stringify(experiment.evaluation ?? {}, null, 1).slice(0, 6_000)}`);
      say(`THE DIFF against ${experiment.baselineRef}:\n${String(task.payload.diff ?? "").slice(0, 40_000)}`);
      say(recallText(db, hypothesis.statement, 8));
      break;
    }
    default:
      throw new Error(`No prompt for task kind ${task.kind}.`);
  }
  return lines.join("\n\n");
}

// ---------------------------------------------------------------------------
// Applying an agent's answer
// ---------------------------------------------------------------------------

const asArray = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
const asString = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);

function applyScout(db: Database, task: Task, output: Record<string, unknown>): Record<string, unknown> {
  let created = 0;
  let duplicates = 0;
  for (const item of asArray<Record<string, unknown>>(output.opportunities).slice(0, 5)) {
    const topic = asString(item.topic);
    const description = asString(item.description);
    if (topic === undefined || description === undefined) continue;
    const { finding, duplicate } = recordFinding(db, {
      topic, description,
      ...(asString(item.problem) ? { problem: asString(item.problem)! } : {}),
      ...(asString(item.technique) ? { technique: asString(item.technique)! } : {}),
      ...(asString(item.relevance) ? { relevance: asString(item.relevance)! } : {}),
      ...(asString(item.expectedImpact) ? { expectedImpact: asString(item.expectedImpact)! } : {}),
      evidence: asArray<Evidence>(item.evidence),
      sources: asArray<Source>(item.sources),
      discoveredBy: "scout",
    });
    if (duplicate) { duplicates += 1; continue; }
    created += 1;
    const priority = finding.expectedImpact === "high" ? 70 : finding.expectedImpact === "low" ? 30 : 50;
    enqueue(db, {
      kind: "research.investigate", role: "researcher", title: `Investigate: ${finding.topic}`, payload: { findingId: finding.id },
      priority, dedupeKey: `research:${finding.id}`, parentTask: task.id, actor: "scout",
      budgetUsd: ROLES.researcher.budgetUsd, timeoutSeconds: ROLES.researcher.timeoutSeconds, maxAttempts: ROLES.researcher.maxAttempts,
    });
  }
  // The Scout's own suggestions join the rotation of areas to explore.
  const extra = asArray<string>(output.nextAreas).filter((area) => typeof area === "string" && area.length > 8).slice(0, 3);
  if (extra.length > 0) {
    const known = JSON.parse(getSetting(db, "scout.extraAreas") ?? "[]") as string[];
    setSetting(db, "scout.extraAreas", json([...new Set([...known, ...extra])].slice(-30)));
  }
  if (created === 0) {
    logActivity(db, { actor: "scout", kind: "scout.dry", subject: `task:${task.id}`, message: `Nothing new in "${String(task.payload.focus)}"${duplicates ? ` (${duplicates} already known)` : ""}; the next pass takes another area.` });
  }
  return { created, duplicates };
}

function applyResearch(db: Database, task: Task, output: Record<string, unknown>): Record<string, unknown> {
  const findingId = String(task.payload.findingId);
  const evidence = asArray<Evidence>(output.evidence);
  // Credible needs more than the model saying so: at least one non-speculative item of evidence.
  const grounded = evidence.some((item) => item.basis === "established" || item.basis === "reported");
  const credible = output.credible === true && grounded;
  const finding = updateFinding(db, findingId, {
    status: credible ? "credible" : "not_credible",
    ...(asString(output.problem) ? { problem: asString(output.problem)! } : {}),
    ...(asString(output.technique) ? { technique: asString(output.technique)! } : {}),
    evidence,
    sources: asArray<Source>(output.sources),
    ...(asString(output.limitations) ? { limitations: asString(output.limitations)! } : {}),
    recommendedExperiments: asArray<string>(output.recommendedExperiments),
    ...(asString(output.summary) ? { description: asString(output.summary)! } : {}),
  }, "researcher");
  if (output.credible === true && !grounded) {
    logActivity(db, { actor: "orchestrator", kind: "finding.downgraded", subject: `finding:${findingId}`, message: "Marked not credible: every piece of evidence was speculative." });
  }
  if (credible) {
    enqueue(db, {
      kind: "design.hypothesise", role: "designer", title: `Hypotheses for: ${finding.topic}`,
      payload: { findingId, workloads: task.payload.workloads }, priority: task.priority, dedupeKey: `design:${findingId}`, parentTask: task.id, actor: "researcher",
      budgetUsd: ROLES.designer.budgetUsd, timeoutSeconds: ROLES.designer.timeoutSeconds, maxAttempts: ROLES.designer.maxAttempts,
    });
  }
  return { credible };
}

function applyDesign(db: Database, task: Task, output: Record<string, unknown>): Record<string, unknown> {
  const findingId = String(task.payload.findingId);
  let accepted = 0;
  const rejected: string[] = [];
  for (const item of asArray<Record<string, unknown>>(output.hypotheses).slice(0, 3)) {
    const candidate = {
      statement: String(item.statement ?? ""),
      metric: String(item.metric ?? ""),
      threshold: Number(item.threshold),
      guardrails: asArray<string>(item.guardrails),
    };
    const problems = hypothesisProblems(candidate, BENCHMARK_METRICS);
    if (problems.length > 0) {
      rejected.push(`${candidate.statement.slice(0, 80)}: ${problems.join("; ")}`);
      continue;
    }
    recordHypothesis(db, {
      findingId, ...candidate,
      proposedChange: String(item.proposedChange ?? ""),
      ...(asString(item.expectedBenefits) ? { expectedBenefits: asString(item.expectedBenefits)! } : {}),
      ...(asString(item.expectedRisks) ? { expectedRisks: asString(item.expectedRisks)! } : {}),
      benchmarkRequirements: [
        `workload:${String(item.workload ?? "all")}`,
        ...(item.needsQualityGate === true ? ["needs-quality-gate"] : []),
        ...asArray<string>(item.benchmarkRequirements),
      ],
      ...(asString(item.complexity) ? { complexity: asString(item.complexity)! } : {}),
      priority: Number.isFinite(Number(item.priority)) ? Number(item.priority) : 50,
      createdBy: "designer",
    });
    accepted += 1;
  }
  for (const reason of rejected) {
    logActivity(db, { actor: "orchestrator", kind: "hypothesis.rejected", subject: `finding:${findingId}`, message: `Not measurable, not recorded: ${reason}` });
  }
  if (accepted === 0) updateFinding(db, findingId, { status: "exhausted" }, "designer");
  return { accepted, rejected: rejected.length };
}

// ---------------------------------------------------------------------------
// Experiments: scheduling, building, evaluating, challenging, publishing
// ---------------------------------------------------------------------------

/** Start experiments for the best proposed hypotheses, up to `maxOpen` in flight. */
export function scheduleExperiments(db: Database, deps: Pick<PipelineDeps, "baselineRef" | "createWorktree">, maxOpen = 1): number {
  const open = listExperiments(db).filter((experiment) => ["planned", "building", "built", "evaluating", "red_team"].includes(experiment.status)).length;
  let started = 0;
  for (const hypothesis of listHypotheses(db, "proposed")) {
    if (open + started >= maxOpen) break;
    const experiment = createExperiment(db, hypothesis.id, hypothesis.statement.slice(0, 120), "orchestrator");
    const baselineRef = deps.baselineRef();
    const { worktree, branch } = deps.createWorktree(experiment.id, baselineRef);
    updateExperiment(db, experiment.id, { baselineRef, worktree, branch, status: "building" }, "orchestrator");
    setHypothesisStatus(db, hypothesis.id, "testing", "orchestrator");
    enqueue(db, {
      kind: "build.implement", role: "builder", title: `Build: ${hypothesis.statement.slice(0, 100)}`, payload: { experimentId: experiment.id },
      priority: hypothesis.priority, dedupeKey: `build:${experiment.id}`,
      budgetUsd: ROLES.builder.budgetUsd, timeoutSeconds: ROLES.builder.timeoutSeconds, maxAttempts: ROLES.builder.maxAttempts,
    });
    started += 1;
  }
  return started;
}

function failExperiment(db: Database, experiment: Experiment, reason: string, lessons: string, retryJustified: boolean, actor: string, status: "failed" | "rejected" = "failed"): void {
  updateExperiment(db, experiment.id, { status, failureReason: reason, lessons, retryJustified }, actor);
  setHypothesisStatus(db, experiment.hypothesisId, status === "failed" && retryJustified ? "proposed" : "refuted", actor);
}

function applyBuild(db: Database, task: Task, output: Record<string, unknown>, deps: PipelineDeps): Record<string, unknown> {
  const experiment = getExperiment(db, String(task.payload.experimentId))!;
  const worktree = experiment.worktree!;
  if (asString(output.blocked) !== undefined) {
    failExperiment(db, experiment, `The Builder could not implement it: ${asString(output.blocked)}`, "The hypothesis as stated is not implementable; the Designer needs a different change.", false, "builder");
    return { built: false };
  }
  const head = deps.headRef(worktree);
  const touched = deps.changedFiles(worktree, experiment.baselineRef!);
  const forbidden = touched.filter((file) => PROTECTED_PATHS.some((pattern) => pattern.test(file)));
  if (head === experiment.baselineRef || touched.length === 0) {
    failExperiment(db, experiment, "The Builder reported work but the branch has no new commit.", "A build that changes nothing proves nothing; retry.", true, "orchestrator");
    return { built: false };
  }
  if (forbidden.length > 0) {
    failExperiment(db, experiment, `The branch changes protected paths: ${forbidden.join(", ")}`, "An experiment may not edit the benchmark, CI, versions or the built site.", false, "orchestrator", "rejected");
    return { built: false };
  }
  if (!deps.isClean(worktree)) {
    failExperiment(db, experiment, "The Builder left uncommitted changes.", "Work that is not committed cannot be evaluated.", true, "orchestrator");
    return { built: false };
  }
  updateExperiment(db, experiment.id, { status: "built", headRef: head, build: { ...output, filesChangedActual: touched } }, "builder");
  enqueue(db, {
    kind: "evaluate.benchmark", role: "evaluator", title: `Evaluate: ${experiment.title}`, payload: { experimentId: experiment.id },
    priority: task.priority + 5, dedupeKey: `evaluate:${experiment.id}`, parentTask: task.id, actor: "builder",
    timeoutSeconds: ROLES.evaluator.timeoutSeconds, maxAttempts: ROLES.evaluator.maxAttempts,
  });
  return { built: true, head, files: touched.length };
}

/** A workload's value of a metric. */
export function metricValue(result: BenchmarkWorkloadResult, metric: BenchmarkMetric): number {
  const tasks = Math.max(1, result.tasks);
  switch (metric) {
    case "billedCostPerTask": return result.costUnits / tasks;
    case "inputTokensPerTask": return result.inputTokens / tasks;
    case "outputTokensPerTask": return result.outputTokens / tasks;
    case "apiCallsPerTask": return result.apiCalls / tasks;
    case "cacheReadShare": return result.cacheReadShare;
  }
}

export type Comparison = {
  workload: string;
  baseline: number;
  experiment: number;
  /** Percent improvement (lower-is-better metrics), or percentage points gained for cacheReadShare. Positive is better. */
  improvement: number;
};

export function compare(baseline: BenchmarkResult, experiment: BenchmarkResult, metric: BenchmarkMetric): Comparison[] {
  return baseline.workloads.flatMap((before) => {
    const after = experiment.workloads.find((entry) => entry.workload === before.workload);
    if (after === undefined) return [];
    const b = metricValue(before, metric);
    const e = metricValue(after, metric);
    const improvement = metric === "cacheReadShare" ? (e - b) * 100 : b === 0 ? 0 : ((b - e) / b) * 100;
    return [{ workload: before.workload, baseline: b, experiment: e, improvement }];
  });
}

export type Evaluation = {
  verdict: "pass" | "fail" | "held";
  reasons: string[];
  metric: string;
  threshold: number;
  workload: string;
  measuredImprovement: number;
  comparisons: Comparison[];
  costComparisons: Comparison[];
  checks: CheckResult[];
  benchmarkVersion: string;
  basis: string;
};

/**
 * The Evaluator's decision, from its own measurements only. Pass needs: every
 * check green; the hypothesis's metric improved by its threshold on its
 * workload; no workload's billed cost worse by more than half a percent; no
 * more calls per task; the prompt cache still safe everywhere it was. A change
 * to what the model reads cannot pass without a measured quality gate: held.
 */
export function evaluate(hypothesis: Hypothesis, baseline: BenchmarkResult, experiment: BenchmarkResult, checks: CheckResult[]): Evaluation {
  const metric = hypothesis.metric as BenchmarkMetric;
  const workload = hypothesis.benchmarkRequirements.find((item) => item.startsWith("workload:"))?.slice("workload:".length) ?? "all";
  const comparisons = compare(baseline, experiment, metric);
  const costComparisons = compare(baseline, experiment, "billedCostPerTask");
  const calls = compare(baseline, experiment, "apiCallsPerTask");
  const reasons: string[] = [];

  const failedChecks = checks.filter((check) => !check.ok);
  if (failedChecks.length > 0) reasons.push(`checks failed: ${failedChecks.map((check) => `${check.name} (${check.detail.slice(0, 160)})`).join("; ")}`);
  if (baseline.version !== experiment.version) reasons.push(`benchmark versions differ (${baseline.version} against ${experiment.version})`);

  const scoped = workload === "all" ? comparisons : comparisons.filter((entry) => entry.workload === workload);
  const measured = scoped.length === 0 ? Number.NaN : scoped.reduce((sum, entry) => sum + entry.improvement, 0) / scoped.length;
  if (scoped.length === 0) reasons.push(`the benchmark has no workload "${workload}"`);
  else if (!(measured >= hypothesis.threshold)) reasons.push(`${metric} on ${workload} improved by ${measured.toFixed(2)}, below the ${hypothesis.threshold} the hypothesis claimed`);

  for (const entry of costComparisons) {
    if (entry.improvement < -0.5) reasons.push(`billed cost per task on ${entry.workload} is ${Math.abs(entry.improvement).toFixed(2)}% HIGHER`);
  }
  for (const entry of calls) {
    if (entry.improvement < -0.01) reasons.push(`more API calls per task on ${entry.workload}`);
  }
  for (const before of baseline.workloads) {
    const after = experiment.workloads.find((entry) => entry.workload === before.workload);
    if (before.cacheSafe && after !== undefined && !after.cacheSafe) reasons.push(`the prompt cache is no longer safe on ${before.workload}: a reduced turn stopped being a prefix of the next`);
    if (after !== undefined && after.errorRate > before.errorRate + 1e-9) reasons.push(`error rate rose on ${before.workload}`);
  }

  let verdict: Evaluation["verdict"] = reasons.length === 0 ? "pass" : "fail";
  if (verdict === "pass" && hypothesis.benchmarkRequirements.includes("needs-quality-gate")) {
    verdict = "held";
    reasons.push("it changes what the model reads, so it needs a measured quality gate on a real model before it can be approved; no provider key is authorised");
  }
  return {
    verdict, reasons, metric, threshold: hypothesis.threshold, workload,
    measuredImprovement: Number.isFinite(measured) ? measured : 0,
    comparisons, costComparisons, checks, benchmarkVersion: experiment.version, basis: experiment.basis,
  };
}

function storeMetrics(db: Database, experimentId: string, arm: "baseline" | "experiment", result: BenchmarkResult, at: string): void {
  const insert = db.prepare(`INSERT INTO metrics (at, source, basis, experiment_id, arm, workload, git_ref, input_tokens, output_tokens, total_tokens,
      api_calls, cost_units, cost_per_success, completion_rate, error_rate, retry_rate) VALUES (?, 'benchmark', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const entry of result.workloads) {
    insert.run(at, result.basis, experimentId, arm, entry.workload, result.gitRef, entry.inputTokens, entry.outputTokens,
      entry.inputTokens + entry.outputTokens, entry.apiCalls, entry.costUnits, entry.costUnits / Math.max(1, entry.tasks), null, entry.errorRate, entry.retryRate);
  }
}

async function runEvaluation(db: Database, task: Task, deps: PipelineDeps, heartbeat: () => void): Promise<Record<string, unknown>> {
  const experiment = getExperiment(db, String(task.payload.experimentId));
  const hypothesis = experiment && getHypothesis(db, experiment.hypothesisId);
  if (experiment === undefined || hypothesis === undefined) throw new Error("The experiment or its hypothesis is missing.");
  updateExperiment(db, experiment.id, { status: "evaluating" }, "evaluator");
  const at = nowIso();

  const checks = await deps.runChecks(experiment.worktree!, heartbeat);
  const config = (task.payload.benchConfig as Record<string, unknown> | undefined);
  const baselineRoot = await deps.baselineCheckout(experiment.baselineRef!, heartbeat);
  const baseline = await deps.runBenchmark(baselineRoot, config, heartbeat);
  const measured = await deps.runBenchmark(experiment.worktree!, config, heartbeat);
  storeMetrics(db, experiment.id, "baseline", baseline, at);
  storeMetrics(db, experiment.id, "experiment", measured, at);

  const evaluation = evaluate(hypothesis, baseline, measured, checks);
  updateExperiment(db, experiment.id, {
    results: { baseline, experiment: measured }, evaluation: evaluation as unknown as Record<string, unknown>, benchmarkVersion: measured.version,
  }, "evaluator");
  logActivity(db, {
    actor: "evaluator", kind: `evaluation.${evaluation.verdict}`, subject: `experiment:${experiment.id}`,
    message: `${evaluation.metric} on ${evaluation.workload}: ${evaluation.measuredImprovement.toFixed(2)} against a threshold of ${evaluation.threshold} [${evaluation.basis}]${evaluation.reasons.length ? ` — ${evaluation.reasons.join("; ")}` : ""}`,
  });

  if (evaluation.verdict === "pass") {
    updateExperiment(db, experiment.id, { status: "red_team" }, "evaluator");
    enqueue(db, {
      kind: "redteam.review", role: "red-team", title: `Challenge: ${experiment.title}`,
      payload: { experimentId: experiment.id, diff: deps.diff(experiment.worktree!, experiment.baselineRef!) },
      priority: task.priority + 5, dedupeKey: `redteam:${experiment.id}`, parentTask: task.id, actor: "evaluator",
      budgetUsd: ROLES["red-team"].budgetUsd, timeoutSeconds: ROLES["red-team"].timeoutSeconds, maxAttempts: ROLES["red-team"].maxAttempts,
    });
  } else if (evaluation.verdict === "held") {
    updateExperiment(db, experiment.id, { status: "held", failureReason: evaluation.reasons.join("; "), lessons: "Passed every offline measure; waiting for a quality gate." }, "evaluator");
    setHypothesisStatus(db, hypothesis.id, "scheduled", "evaluator");
  } else {
    const improvedSomething = evaluation.measuredImprovement > 0;
    failExperiment(db, experiment, evaluation.reasons.join("; "),
      improvedSomething
        ? `It moved ${evaluation.metric} by ${evaluation.measuredImprovement.toFixed(2)} but did not clear every bar; a narrower variant may.`
        : `No measurable improvement in ${evaluation.metric}; this approach does not help the benchmark workloads.`,
      false, "evaluator");
  }
  return { verdict: evaluation.verdict, measuredImprovement: evaluation.measuredImprovement };
}

function applyRedTeam(db: Database, task: Task, output: Record<string, unknown>): Record<string, unknown> {
  const experiment = getExperiment(db, String(task.payload.experimentId))!;
  const findings = asArray<Record<string, unknown>>(output.findings);
  const blocking = findings.filter((finding) => finding.severity === "blocking");
  // A block must point at something; a bare "block" with no blocking finding is not one.
  const blocked = output.verdict === "block" && blocking.length > 0;
  updateExperiment(db, experiment.id, { redTeam: output }, "red-team");
  if (blocked) {
    failExperiment(db, experiment, `Red Team: ${blocking.map((finding) => String(finding.title)).join("; ")}`,
      blocking.map((finding) => String(finding.detail)).join(" ").slice(0, 1_500), true, "red-team", "rejected");
    return { verdict: "block", blocking: blocking.length };
  }
  updateExperiment(db, experiment.id, { status: "approved" }, "red-team");
  setHypothesisStatus(db, experiment.hypothesisId, "supported", "red-team");
  enqueue(db, {
    kind: "pr.prepare", role: "evaluator", title: `Pull request: ${experiment.title}`, payload: { experimentId: experiment.id },
    priority: task.priority + 5, dedupeKey: `pr:${experiment.id}`, parentTask: task.id, actor: "red-team",
  });
  return { verdict: "pass", findings: findings.length };
}

/** The pull request text: the claim, the evaluator's numbers, the challenge it survived. */
export function pullRequestBody(experiment: Experiment, hypothesis: Hypothesis): string {
  const evaluation = experiment.evaluation as unknown as Evaluation | undefined;
  const redTeam = experiment.redTeam as { findings?: Record<string, unknown>[]; attemptsMade?: string[] } | undefined;
  const rows = (evaluation?.costComparisons ?? []).map((entry) =>
    `| ${entry.workload} | ${entry.baseline.toFixed(1)} | ${entry.experiment.toFixed(1)} | ${entry.improvement >= 0 ? "+" : ""}${entry.improvement.toFixed(2)}% |`);
  return [
    `## Hypothesis`, hypothesis.statement, "",
    `## What changed`, String((experiment.build as { summary?: string } | undefined)?.summary ?? hypothesis.proposedChange), "",
    `## Measured by the lab's Evaluator (${evaluation?.basis ?? "SIMULATOR"}, benchmark ${evaluation?.benchmarkVersion ?? "?"})`,
    `Baseline \`${experiment.baselineRef}\` against experiment \`${experiment.headRef}\`. ${evaluation?.metric} on ${evaluation?.workload}: ` +
      `${evaluation?.measuredImprovement.toFixed(2)} against a threshold of ${evaluation?.threshold}.`, "",
    `Billed cost per task, in base-input-token units:`, "",
    `| Workload | Baseline | Experiment | Change |`, `|---|---|---|---|`, ...rows, "",
    `Checks: ${(evaluation?.checks ?? []).map((check) => `${check.name} ${check.ok ? "passed" : "FAILED"}`).join(", ")}.`, "",
    `No model was run: quality is not measured here, only guarded (tests, cache safety, no rise in calls or errors).`, "",
    `## Red Team`,
    `Tried: ${(redTeam?.attemptsMade ?? []).join("; ") || "nothing recorded"}.`,
    ...(redTeam?.findings ?? []).map((finding) => `- [${String(finding.severity)}] ${String(finding.title)}: ${String(finding.detail)}`), "",
    `## Provenance`,
    `Produced by the autonomous lab: experiment \`${experiment.id}\`, hypothesis \`${hypothesis.id}\`${hypothesis.findingId ? `, finding \`${hypothesis.findingId}\`` : ""}. Merging is a human decision.`,
    "", "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\n");
}

function runPublish(db: Database, task: Task, deps: PipelineDeps): Record<string, unknown> {
  const experiment = getExperiment(db, String(task.payload.experimentId));
  const hypothesis = experiment && getHypothesis(db, experiment.hypothesisId);
  if (experiment === undefined || hypothesis === undefined) throw new Error("The experiment or its hypothesis is missing.");
  if (experiment.status !== "approved") throw new Error(`Experiment ${experiment.id} is ${experiment.status}, not approved: nothing is published.`);
  const body = pullRequestBody(experiment, hypothesis);
  const published = deps.publish(experiment, body);
  const at = nowIso();
  const status = published.prUrl !== undefined ? "pr_open" : "pr_ready";
  db.prepare(`INSERT INTO implementations (id, experiment_id, branch, commits, pr_url, pr_number, pr_body_path, tests, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    newId("impl"), experiment.id, experiment.branch ?? "", json([experiment.headRef]), published.prUrl ?? published.compareUrl ?? null,
    published.prNumber ?? null, published.bodyPath ?? null, json((experiment.evaluation as { checks?: unknown } | undefined)?.checks ?? []), status, at, at,
  );
  updateExperiment(db, experiment.id, { status }, "evaluator");
  logActivity(db, { actor: "evaluator", kind: `implementation.${status}`, subject: `experiment:${experiment.id}`, message: `${experiment.branch}: ${published.note}` });
  return { status, ...published };
}

// ---------------------------------------------------------------------------
// The Maintainer
// ---------------------------------------------------------------------------

function runMaintainer(db: Database, task: Task, deps: PipelineDeps): Record<string, unknown> {
  const signals: string[] = [];
  // 0. A pull request a human merged: the experiment's commit is now on the main branch.
  let merged = 0;
  if (deps.isMerged !== undefined) {
    for (const experiment of listExperiments(db).filter((entry) => entry.status === "pr_ready" || entry.status === "pr_open")) {
      if (experiment.headRef === undefined || !deps.isMerged(experiment.headRef)) continue;
      const at = nowIso();
      updateExperiment(db, experiment.id, { status: "merged" }, "maintainer", at);
      db.prepare("UPDATE implementations SET status = 'merged', merged_at = ?, approved_by = 'human', updated_at = ? WHERE experiment_id = ?").run(at, at, experiment.id);
      merged += 1;
    }
  }
  // 1. Benchmark history: the latest baseline against the one before it, per workload.
  const rows = db.prepare(`SELECT workload, cost_per_success AS cost, at, git_ref FROM metrics
    WHERE source = 'benchmark' AND arm = 'baseline' ORDER BY at DESC, id DESC`).all();
  const seen = new Map<string, { cost: number; ref: string }[]>();
  for (const row of rows) {
    const list = seen.get(row.workload as string) ?? [];
    if (list.length < 2 && !list.some((entry) => entry.ref === row.git_ref)) list.push({ cost: Number(row.cost), ref: String(row.git_ref) });
    seen.set(row.workload as string, list);
  }
  for (const [workload, list] of seen) {
    if (list.length < 2 || list[1]!.cost === 0) continue;
    const change = ((list[0]!.cost - list[1]!.cost) / list[1]!.cost) * 100;
    if (change > 1) signals.push(`billed cost per task on "${workload}" rose ${change.toFixed(1)}% between ${list[1]!.ref} and ${list[0]!.ref}`);
  }
  // 2. Content-blind production signals, when this machine has any.
  const production = deps.productionSignals?.();
  if (production !== undefined && production.requests >= 50) {
    db.prepare(`INSERT INTO metrics (at, source, basis, workload, error_rate, retry_rate, api_calls) VALUES (?, 'production', 'LIVE', 'local-ledger', ?, ?, ?)`)
      .run(nowIso(), production.failureRate, production.retryRate, production.requests);
    if (production.retryRate > 0.08) signals.push(`${(production.retryRate * 100).toFixed(1)}% of recent local requests were byte-identical retries`);
    if (production.failureRate > 0.05) signals.push(`${(production.failureRate * 100).toFixed(1)}% of recent local requests failed at the provider`);
    if (production.cacheReadShare < 0.3) signals.push(`only ${(production.cacheReadShare * 100).toFixed(0)}% of recent local input tokens were cache reads`);
  }
  // 3. Experiments that keep failing for the same reason are a research question.
  const failures = listExperiments(db).filter((experiment) => experiment.status === "failed" || experiment.status === "rejected").slice(0, 10);
  if (failures.length >= 3) signals.push(`${failures.length} recent experiments failed; the last: ${failures[0]!.failureReason?.slice(0, 200)}`);

  for (const signal of signals) {
    logActivity(db, { actor: "maintainer", kind: "maintainer.signal", subject: `task:${task.id}`, message: signal });
    enqueue(db, {
      kind: "scout.discover", role: "scout", title: `Follow a signal: ${signal.slice(0, 90)}`,
      payload: { focus: "a regression or inefficiency the lab's own measurements show", signal },
      priority: 65, dedupeKey: `scout:signal:${signal.slice(0, 60)}`, parentTask: task.id, actor: "maintainer",
      budgetUsd: ROLES.scout.budgetUsd, timeoutSeconds: ROLES.scout.timeoutSeconds, maxAttempts: ROLES.scout.maxAttempts,
    });
  }
  if (signals.length === 0) logActivity(db, { actor: "maintainer", kind: "maintainer.quiet", subject: `task:${task.id}`, message: "No regression in the benchmark history and no production signal." });
  return { signals, merged };
}

// ---------------------------------------------------------------------------
// Running one task
// ---------------------------------------------------------------------------

export type TaskOutcome = { ok: true; result: unknown; usage: RunUsage } | { ok: false; error: string; retryable: boolean; usage: RunUsage };

/** Top-level keys the schema requires that the answer lacks. */
function missingKeys(role: RoleDefinition, output: Record<string, unknown>): string[] {
  const required = (role.outputSchema.required as string[] | undefined) ?? [];
  return required.filter((key) => output[key] === undefined || output[key] === null);
}

export async function runTask(db: Database, task: Task, deps: PipelineDeps, heartbeat: () => void = () => {}): Promise<TaskOutcome> {
  const role = ROLES[task.role as keyof typeof ROLES];
  if (role === undefined || !role.kinds.includes(task.kind)) {
    return { ok: false, error: `Role ${task.role} may not run ${task.kind}.`, retryable: false, usage: {} };
  }
  try {
    if (role.runtime === "code") {
      const result = task.kind === "evaluate.benchmark" ? await runEvaluation(db, task, deps, heartbeat)
        : task.kind === "pr.prepare" ? runPublish(db, task, deps)
        : runMaintainer(db, task, deps);
      return { ok: true, result, usage: {} };
    }
    const prompt = promptFor(db, task);
    const experiment = role.workspace === "experiment" ? getExperiment(db, String(task.payload.experimentId)) : undefined;
    const cwd = experiment?.worktree ?? deps.repositoryRoot;
    const run = await deps.runAgent(role, prompt, { cwd, task, heartbeat });
    if (!run.ok) return run;
    const missing = missingKeys(role, run.output);
    if (missing.length > 0) {
      return { ok: false, error: `The answer is missing required fields: ${missing.join(", ")}.`, retryable: true, usage: run.usage };
    }
    const result = task.kind === "scout.discover" ? applyScout(db, task, run.output)
      : task.kind === "research.investigate" ? applyResearch(db, task, run.output)
      : task.kind === "design.hypothesise" ? applyDesign(db, task, run.output)
      : task.kind === "build.implement" ? applyBuild(db, task, run.output, deps)
      : applyRedTeam(db, task, run.output);
    return { ok: true, result, usage: run.usage };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), retryable: true, usage: {} };
  }
}

// ---------------------------------------------------------------------------
// Keeping the queue from running dry
// ---------------------------------------------------------------------------

/**
 * Make sure there is always something worth doing. Called by the orchestrator
 * every tick: schedules experiments for waiting hypotheses, keeps the
 * Maintainer on its interval, and when nothing at all is queued or running
 * sends the Scout to the next focus area in the rotation.
 */
export function generateWork(
  db: Database,
  deps: Pick<PipelineDeps, "baselineRef" | "createWorktree">,
  options: { maintainerEveryMinutes?: number; maxOpenExperiments?: number; workloads?: string } = {},
  at: string = nowIso(),
): { experiments: number; scouted: boolean; maintained: boolean } {
  const experiments = scheduleExperiments(db, deps, options.maxOpenExperiments ?? 1);

  let maintained = false;
  const lastMaintained = getSetting(db, "maintainer.lastQueued");
  const interval = (options.maintainerEveryMinutes ?? 360) * 60_000;
  if (lastMaintained === undefined || Date.parse(at) - Date.parse(lastMaintained) >= interval) {
    const { created } = enqueue(db, { kind: "maintain.monitor", role: "maintainer", title: "Review metrics and deployed changes", priority: 40, dedupeKey: "maintain.monitor" }, at);
    if (created) setSetting(db, "maintainer.lastQueued", at);
    maintained = created;
  }

  let scouted = false;
  const live = Number(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('queued', 'running') AND kind != 'maintain.monitor'").get()!.n);
  if (live === 0 && experiments === 0) {
    const extra = JSON.parse(getSetting(db, "scout.extraAreas") ?? "[]") as string[];
    const areas = [...FOCUS_AREAS, ...extra];
    const cursor = Number(getSetting(db, "scout.cursor") ?? "0");
    const focus = areas[cursor % areas.length]!;
    const { created } = enqueue(db, {
      kind: "scout.discover", role: "scout", title: `Scout: ${focus.slice(0, 90)}`, payload: { focus, workloads: options.workloads },
      priority: 45, dedupeKey: "scout.discover",
      budgetUsd: ROLES.scout.budgetUsd, timeoutSeconds: ROLES.scout.timeoutSeconds, maxAttempts: ROLES.scout.maxAttempts,
    }, at);
    if (created) setSetting(db, "scout.cursor", String(cursor + 1));
    scouted = created;
  }
  return { experiments, scouted, maintained };
}
