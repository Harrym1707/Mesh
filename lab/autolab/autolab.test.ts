import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findDuplicateFinding, getExperiment, hypothesisProblems, listExperiments, listFindings, listHypotheses, recall, recallText,
  recordFinding, similarity, type Experiment,
} from "./knowledge.js";
import { DEFAULT_CONFIG, loadConfig, orchestratorState, saveConfig, startableRoles, tick, workOnce } from "./orchestrator.js";
import {
  BENCHMARK_METRICS, FOCUS_AREAS, evaluate, generateWork, pullRequestBody,
  type AgentResult, type BenchmarkResult, type PipelineDeps,
} from "./pipeline.js";
import { backoffSeconds, claim, complete, enqueue, fail, getTask, heartbeat, listTasks, queueCounts, reapStalled, spendToday } from "./queue.js";
import { ROLES, ROLE_IDS, roleForKind, type RoleDefinition, type RoleId } from "./roles.js";
import { openStore, sqliteAvailable, type Database } from "./store.js";
import { agentArguments } from "./agent-runner.js";
import { dashboardData, validatedOptimisations, weekOf } from "./dashboard.js";

const T0 = "2026-11-24T09:00:00.000Z";
const later = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const memory = (): Database => openStore(":memory:");

describe.skipIf(!sqliteAvailable())("the task queue", () => {
  it("keeps one live task per dedupe key, and frees the key when the task ends", () => {
    const db = memory();
    const first = enqueue(db, { kind: "scout.discover", role: "scout", title: "a", dedupeKey: "k" }, T0);
    const second = enqueue(db, { kind: "scout.discover", role: "scout", title: "b", dedupeKey: "k" }, T0);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.task.id).toBe(first.task.id);
    claim(db, "w1", ["scout"], T0);
    expect(enqueue(db, { kind: "scout.discover", role: "scout", title: "c", dedupeKey: "k" }, T0).created).toBe(false); // still running
    complete(db, first.task.id, "w1", {}, {}, later(5));
    expect(enqueue(db, { kind: "scout.discover", role: "scout", title: "d", dedupeKey: "k" }, later(6)).created).toBe(true);
  });

  it("hands each task to exactly one worker, highest priority first, only to a role that may run it, only when due", () => {
    const db = memory();
    enqueue(db, { kind: "x", role: "scout", title: "low", priority: 10 }, T0);
    const high = enqueue(db, { kind: "x", role: "scout", title: "high", priority: 90 }, T0).task;
    enqueue(db, { kind: "x", role: "builder", title: "other role", priority: 99 }, T0);
    enqueue(db, { kind: "x", role: "scout", title: "not yet", priority: 100, runAfter: later(600) }, T0);

    const a = claim(db, "w1", ["scout"], T0)!;
    const b = claim(db, "w2", ["scout"], T0)!;
    expect(a.id).toBe(high.id);
    expect(b.title).toBe("low");
    expect(claim(db, "w3", ["scout"], T0)).toBeUndefined(); // the due ones are taken
    expect(claim(db, "w3", ["scout"], later(601))!.title).toBe("not yet");
    expect(claim(db, "w4", [], T0)).toBeUndefined();
    expect(getTask(db, a.id)!.status).toBe("running");
    expect(getTask(db, a.id)!.attempts).toBe(1);
  });

  it("holds a task until what it depends on has succeeded, and cancels it if that can never happen", () => {
    const db = memory();
    const first = enqueue(db, { kind: "x", role: "scout", title: "first" }, T0).task;
    const then = enqueue(db, { kind: "x", role: "scout", title: "then", dependsOn: [first.id], priority: 99 }, T0).task;
    expect(claim(db, "w1", ["scout"], T0)!.id).toBe(first.id); // the dependent has higher priority but is not ready
    expect(claim(db, "w2", ["scout"], T0)).toBeUndefined();
    complete(db, first.id, "w1", {}, {}, later(1));
    expect(claim(db, "w2", ["scout"], later(2))!.id).toBe(then.id);

    const doomed = enqueue(db, { kind: "x", role: "scout", title: "doomed", maxAttempts: 1 }, T0).task;
    const orphan = enqueue(db, { kind: "x", role: "scout", title: "orphan", dependsOn: [doomed.id] }, T0).task;
    claim(db, "w3", ["scout"], later(3));
    expect(fail(db, doomed.id, "w3", "broke", { at: later(4) })).toBe("dead");
    expect(claim(db, "w4", ["scout"], later(5))).toBeUndefined();
    expect(getTask(db, orphan.id)!.status).toBe("cancelled");
    expect(getTask(db, orphan.id)!.error).toMatch(/did not succeed/);
  });

  it("retries a failed task with a growing delay, then gives up; a failure no retry can fix is dead at once", () => {
    const db = memory();
    const task = enqueue(db, { kind: "x", role: "scout", title: "flaky", maxAttempts: 3 }, T0).task;
    claim(db, "w1", ["scout"], T0);
    expect(fail(db, task.id, "w1", "timeout", { at: T0 })).toBe("queued");
    expect(claim(db, "w1", ["scout"], later(30))).toBeUndefined(); // backing off
    const second = claim(db, "w1", ["scout"], later(backoffSeconds(1) + 1))!;
    expect(second.attempts).toBe(2);
    expect(fail(db, task.id, "w1", "timeout", { at: later(100) })).toBe("queued");
    claim(db, "w1", ["scout"], later(100 + backoffSeconds(2) + 1));
    expect(fail(db, task.id, "w1", "timeout", { at: later(2_000) })).toBe("dead");
    expect(getTask(db, task.id)!.status).toBe("dead");
    expect([backoffSeconds(1), backoffSeconds(2), backoffSeconds(3), backoffSeconds(9)]).toEqual([60, 240, 960, 3_600]);

    const fatal = enqueue(db, { kind: "x", role: "scout", title: "fatal" }, later(3_000)).task;
    claim(db, "w1", ["scout"], later(3_000));
    expect(fail(db, fatal.id, "w1", "not allowed", { retryable: false, at: later(3_001) })).toBe("dead");
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_runs").get()!.n).toBe(4);
  });

  it("only the worker that holds a task may heartbeat, complete or fail it", () => {
    const db = memory();
    const task = enqueue(db, { kind: "x", role: "scout", title: "mine" }, T0).task;
    claim(db, "w1", ["scout"], T0);
    expect(heartbeat(db, task.id, "w2", later(1))).toBe(false);
    expect(complete(db, task.id, "w2", {}, {}, later(1))).toBe(false);
    expect(fail(db, task.id, "w2", "x", { at: later(1) })).toBeUndefined();
    expect(heartbeat(db, task.id, "w1", later(2))).toBe(true);
    expect(complete(db, task.id, "w1", { ok: 1 }, { costUsd: 0.5, tokensIn: 10, tokensOut: 2 }, later(3))).toBe(true);
    expect(getTask(db, task.id)!.result).toEqual({ ok: 1 });
    expect(spendToday(db, later(3))).toEqual({ usd: 0.5, runs: 1 });
  });

  it("takes back a task whose worker went quiet or ran past its limit", () => {
    const db = memory();
    const quiet = enqueue(db, { kind: "x", role: "scout", title: "quiet" }, T0).task;
    const slow = enqueue(db, { kind: "x", role: "scout", title: "slow", timeoutSeconds: 60 }, T0).task;
    const fine = enqueue(db, { kind: "x", role: "scout", title: "fine" }, T0).task;
    for (const worker of ["w1", "w2", "w3"]) claim(db, worker, ["scout"], T0);
    heartbeat(db, slow.id, "w2", later(100));
    heartbeat(db, fine.id, "w3", later(100));
    const reaped = reapStalled(db, 120, later(130));
    expect(reaped.map((entry) => entry.taskId).sort()).toEqual([quiet.id, slow.id].sort());
    expect(reaped.find((entry) => entry.taskId === slow.id)!.reason).toMatch(/60s limit/);
    expect(getTask(db, quiet.id)!.status).toBe("queued");
    expect(getTask(db, fine.id)!.status).toBe("running");
    // The worker that was presumed dead cannot complete the task it lost.
    expect(complete(db, quiet.id, "w1", {}, {}, later(131))).toBe(false);
    const outcomes = db.prepare("SELECT outcome FROM task_runs WHERE outcome IS NOT NULL ORDER BY id").all().map((row) => row.outcome);
    expect(outcomes.sort()).toEqual(["stalled", "timed_out"]);
  });

  it("survives a restart: the queue and the knowledge are in the file, not the process", () => {
    const path = join(mkdtempSync(join(tmpdir(), "autolab-")), "nested", "autolab.db");
    const first = openStore(path);
    const task = enqueue(first, { kind: "x", role: "scout", title: "persisted", payload: { n: 1 } }, T0).task;
    claim(first, "w1", ["scout"], T0);
    recordFinding(first, { topic: "Prompt cache breakpoints", description: "Where to place them.", discoveredBy: "scout" }, T0);
    first.close();

    const second = openStore(path); // a new process
    expect(getTask(second, task.id)!.status).toBe("running");
    expect(getTask(second, task.id)!.payload).toEqual({ n: 1 });
    expect(listFindings(second)).toHaveLength(1);
    expect(reapStalled(second, 120, later(500))).toHaveLength(1); // its worker died with the old process
    expect(claim(second, "w2", ["scout"], later(600))!.id).toBe(task.id);
    expect(queueCounts(second).running).toBe(1);
    second.close();
  });
});

describe.skipIf(!sqliteAvailable())("the knowledge engine", () => {
  it("recognises the same research under different wording, and keeps distinct research apart", () => {
    const db = memory();
    const first = recordFinding(db, { topic: "Serialise the first request of a multi-agent fan-out to avoid prompt cache races", description: "Parallel sub-agents each pay the cache write.", discoveredBy: "scout" }, T0);
    expect(first.duplicate).toBe(false);
    const reworded = recordFinding(db, { topic: "Avoiding prompt cache races when a fan-out of multi-agent requests is serialised first", description: "Sub-agents in parallel all pay the write.", discoveredBy: "scout" }, later(1));
    expect(reworded.duplicate).toBe(true);
    expect(reworded.finding.id).toBe(first.finding.id);
    const exact = recordFinding(db, { topic: "serialise the FIRST request of a multi-agent fan-out, to avoid prompt cache races", description: "x", discoveredBy: "scout" }, later(2));
    expect(exact.duplicate).toBe(true);
    const different = recordFinding(db, { topic: "Batch tier pricing for latency-tolerant workloads", description: "Half price for asynchronous work.", discoveredBy: "scout" }, later(3));
    expect(different.duplicate).toBe(false);
    expect(listFindings(db)).toHaveLength(2);
    expect(findDuplicateFinding(db, "Long-context surcharge thresholds")).toBeUndefined();
    expect(similarity("prompt cache races", "prompt cache races")).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'finding.duplicate'").get()!.n).toBe(2);
  });

  it("refuses a hypothesis that is not measurable", () => {
    const good = { statement: "billedCostPerTask on agent-loop falls by at least 5% with cache safety holding", metric: "billedCostPerTask", threshold: 5, guardrails: ["no test fails"] };
    expect(hypothesisProblems(good, BENCHMARK_METRICS)).toEqual([]);
    expect(hypothesisProblems({ ...good, statement: "improve context efficiency" }, BENCHMARK_METRICS).join(" ")).toMatch(/no number/);
    expect(hypothesisProblems({ ...good, metric: "vibes" }, BENCHMARK_METRICS).join(" ")).toMatch(/not one the benchmark reports/);
    expect(hypothesisProblems({ ...good, threshold: 0 }, BENCHMARK_METRICS).join(" ")).toMatch(/positive/);
    expect(hypothesisProblems({ ...good, guardrails: [] }, BENCHMARK_METRICS).join(" ")).toMatch(/guardrail/);
  });

  it("recalls what is known, failed experiments and their lessons included, and says so when it knows nothing", () => {
    const db = memory();
    expect(recallText(db, "prompt cache lifetime")).toMatch(/holds nothing/);
    recordFinding(db, { topic: "One-hour prompt cache lifetime for sparse traffic", description: "Calls six minutes apart miss a five-minute cache.", discoveredBy: "scout" }, T0);
    const recalled = recall(db, "prompt cache lifetime for calls minutes apart");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]!.summary).toMatch(/One-hour prompt cache lifetime/);
    expect(recallText(db, "cache lifetime")).toMatch(/already knows/);
    expect(recall(db, "")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The whole loop, with stand-ins for the agents, git and the benchmark
// ---------------------------------------------------------------------------

type Script = Partial<Record<RoleId, (prompt: string) => Record<string, unknown> | Error>>;

function bench(costs: Record<string, number>, overrides: Partial<BenchmarkResult["workloads"][number]> = {}, version = "v1"): BenchmarkResult {
  return {
    version, basis: "SIMULATOR", gitRef: "ref",
    workloads: Object.entries(costs).map(([workload, costUnits]) => ({
      workload, tasks: 10, apiCalls: 50, inputTokens: 100_000, outputTokens: 5_000, costUnits, cacheReadShare: 0.5,
      cacheSafe: true, errorRate: 0, retryRate: 0, ...overrides,
    })),
  };
}

function world(script: Script, options: {
  baseline?: BenchmarkResult; experiment?: BenchmarkResult; changed?: string[]; clean?: boolean; checksOk?: boolean; prUrl?: string;
} = {}): { deps: PipelineDeps; prompts: { role: RoleId; prompt: string; cwd: string }[]; published: Experiment[] } {
  const prompts: { role: RoleId; prompt: string; cwd: string }[] = [];
  const published: Experiment[] = [];
  let head = "base000";
  const deps: PipelineDeps = {
    repositoryRoot: "/repo",
    runAgent: async (role: RoleDefinition, prompt: string, context): Promise<AgentResult> => {
      prompts.push({ role: role.id, prompt, cwd: context.cwd });
      const answer = script[role.id]?.(prompt);
      if (answer === undefined) return { ok: false, error: `no script for ${role.id}`, retryable: false, usage: {} };
      if (answer instanceof Error) return { ok: false, error: answer.message, retryable: true, usage: { costUsd: 0.1 } };
      if (role.id === "builder" && answer.committed === true) head = "head111";
      return { ok: true, output: answer, usage: { costUsd: 0.25, tokensIn: 1_000, tokensOut: 200 } };
    },
    baselineRef: () => "base000",
    createWorktree: (experimentId) => ({ worktree: `/worktrees/${experimentId}`, branch: `autolab/${experimentId}` }),
    headRef: () => head,
    isClean: () => options.clean ?? true,
    changedFiles: () => (head === "base000" ? [] : options.changed ?? ["packages/sdk-js/src/reduce-request.ts"]),
    diff: () => "diff --git a/packages/sdk-js/src/reduce-request.ts b/packages/sdk-js/src/reduce-request.ts\n+ changed",
    runChecks: () => [{ name: "build", ok: true, detail: "" }, { name: "tests", ok: options.checksOk ?? true, detail: options.checksOk === false ? "1 failed" : "1300 passed" }],
    runBenchmark: (root) => (root === "/baseline" ? options.baseline ?? bench({ "agent-loop": 1_000, rag: 500 }) : options.experiment ?? bench({ "agent-loop": 900, rag: 500 })),
    baselineCheckout: () => "/baseline",
    publish: (experiment) => {
      published.push(experiment);
      return options.prUrl ? { pushed: true, prUrl: options.prUrl, prNumber: 99, note: "pull request opened" } : { pushed: true, compareUrl: "https://example.invalid/compare", note: "pushed; pull request text stored" };
    },
  };
  return { deps, prompts, published };
}

const SCOUT = (): Record<string, unknown> => ({
  opportunities: [{
    topic: "Rolling cache breakpoints for long tool loops", description: "Move the breakpoint forward as the loop grows.",
    problem: "Long loops outrun the lookback.", technique: "Place breakpoints every N blocks.", relevance: "Agent loops are Mesh's main workload.",
    expectedImpact: "high", evidence: [{ claim: "Providers document a lookback window.", basis: "reported", source: "provider docs" }],
    sources: [{ title: "Prompt caching documentation", url: "https://example.invalid/docs", read: true }],
  }],
  areasExplored: ["prompt caching"], nextAreas: ["context editing interfaces offered by providers"],
});
const RESEARCH = (): Record<string, unknown> => ({
  credible: true, summary: "Credible: the lookback is documented.", problem: "Long loops outrun the lookback.", technique: "Rolling breakpoints.",
  evidence: [{ claim: "Documented lookback of 20 blocks.", basis: "established", source: "provider docs" }],
  sources: [{ title: "Prompt caching documentation", read: true }], limitations: "At most four breakpoints.", recommendedExperiments: ["Replay long loops with rolling breakpoints."],
});
const DESIGN = (): Record<string, unknown> => ({
  hypotheses: [
    { statement: "billedCostPerTask on agent-loop falls by at least 5% with rolling breakpoints", proposedChange: "Add rolling breakpoints to the stamp.", metric: "billedCostPerTask", workload: "agent-loop", threshold: 5, guardrails: ["cache safety holds", "no test fails"], complexity: "small", priority: 70, needsQualityGate: false },
    { statement: "make caching better", proposedChange: "x", metric: "billedCostPerTask", workload: "all", threshold: 1, guardrails: ["none"], complexity: "small", priority: 10, needsQualityGate: false },
  ],
});
const BUILD = (): Record<string, unknown> => ({ summary: "Added rolling breakpoints.", filesChanged: ["packages/sdk-js/src/reduce-request.ts"], committed: true });
const REDTEAM_PASS = (): Record<string, unknown> => ({ verdict: "pass", findings: [{ severity: "minor", title: "Naming", detail: "A helper could be clearer." }], attemptsMade: ["ran the cache check", "looked for extra calls"] });

async function drain(db: Database, deps: PipelineDeps, maxSteps = 40): Promise<string[]> {
  const ran: string[] = [];
  let clock = 0;
  for (let step = 0; step < maxSteps; step += 1) {
    clock += 4_000; // far enough apart that every retry backoff has elapsed
    // Follow-on tasks are queued at the real clock, so the loop's clock runs ahead of it.
    const at = new Date(Date.now() + clock * 1000).toISOString();
    generateWork(db, deps, { maintainerEveryMinutes: 1_000_000 }, at);
    const task = claim(db, "test-worker", ROLE_IDS, at);
    if (task === undefined) break;
    const { runTask } = await import("./pipeline.js");
    const outcome = await runTask(db, task, deps);
    if (outcome.ok) complete(db, task.id, "test-worker", outcome.result, outcome.usage, at);
    else fail(db, task.id, "test-worker", outcome.error, { retryable: outcome.retryable, usage: outcome.usage, at });
    ran.push(`${task.kind}:${outcome.ok ? "ok" : "failed"}`);
    if (task.kind === "pr.prepare" || task.kind === "maintain.monitor") continue;
  }
  return ran;
}

describe.skipIf(!sqliteAvailable())("the improvement loop, end to end with stand-in agents", () => {
  it("discovers, researches, hypothesises, builds, evaluates, challenges and prepares a pull request, recording every step", async () => {
    const db = memory();
    let scouted = 0;
    const { deps, prompts, published } = world({
      scout: () => { scouted += 1; return scouted === 1 ? SCOUT() : { opportunities: SCOUT().opportunities, areasExplored: ["again"], nothingNew: "nothing new" }; },
      researcher: RESEARCH, designer: DESIGN, builder: BUILD, "red-team": REDTEAM_PASS,
    });
    db.prepare("INSERT INTO settings (key, value) VALUES ('maintainer.lastQueued', ?)").run(later(1_000_000));
    const ran = await drain(db, deps, 8);
    expect(ran.slice(0, 7)).toEqual([
      "scout.discover:ok", "research.investigate:ok", "design.hypothesise:ok", "build.implement:ok",
      "evaluate.benchmark:ok", "redteam.review:ok", "pr.prepare:ok",
    ]);

    // Knowledge: one finding (credible), one measurable hypothesis (the vague one was refused), one experiment.
    const finding = listFindings(db)[0]!;
    expect(finding.status).toBe("credible");
    expect(finding.limitations).toBe("At most four breakpoints.");
    expect(listHypotheses(db)).toHaveLength(1);
    expect(listHypotheses(db)[0]!.status).toBe("supported");
    expect(db.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'hypothesis.rejected'").get()!.n).toBe(1);

    const experiment = listExperiments(db)[0]!;
    expect(experiment.status).toBe("pr_ready");
    expect(experiment.baselineRef).toBe("base000");
    expect(experiment.headRef).toBe("head111");
    expect((experiment.evaluation as { verdict: string; measuredImprovement: number }).verdict).toBe("pass");
    expect((experiment.evaluation as { measuredImprovement: number }).measuredImprovement).toBeCloseTo(10, 6);
    expect(published).toHaveLength(1);

    // The implementation row and the pull request text carry the evaluator's numbers.
    const implementation = db.prepare("SELECT * FROM implementations").get()!;
    expect(implementation.status).toBe("pr_ready");
    expect(implementation.branch).toBe(experiment.branch);
    const body = pullRequestBody(getExperiment(db, experiment.id)!, listHypotheses(db)[0]!);
    expect(body).toContain("| agent-loop | 100.0 | 90.0 | +10.00% |");
    expect(body).toContain("Merging is a human decision.");
    expect(body).toContain("No model was run");

    // Metrics for both arms are stored; the activity log tells the story.
    expect(db.prepare("SELECT COUNT(*) AS n FROM metrics WHERE arm = 'baseline'").get()!.n).toBe(2);
    expect(db.prepare("SELECT COUNT(*) AS n FROM metrics WHERE arm = 'experiment'").get()!.n).toBe(2);
    const kinds = db.prepare("SELECT kind FROM activity ORDER BY id").all().map((row) => row.kind as string);
    for (const kind of ["finding.recorded", "finding.credible", "hypothesis.recorded", "experiment.building", "experiment.built", "evaluation.pass", "experiment.approved", "implementation.pr_ready"]) {
      expect(kinds, kind).toContain(kind);
    }

    // Each agent was told what the lab already knew; the Red Team saw the evaluator's numbers and the diff, not the Builder's summary.
    expect(prompts.find((entry) => entry.role === "researcher")!.prompt).toContain("Rolling cache breakpoints for long tool loops");
    expect(prompts.find((entry) => entry.role === "builder")!.cwd).toBe(experiment.worktree);
    const redTeamPrompt = prompts.find((entry) => entry.role === "red-team")!.prompt;
    expect(redTeamPrompt).toContain("THE EVALUATOR'S MEASUREMENTS");
    expect(redTeamPrompt).toContain("diff --git");
    expect(redTeamPrompt).not.toContain("Added rolling breakpoints.");

    // With the queue empty the Scout went out again, to the NEXT area, and its rediscovery was recognised.
    expect(ran[7]).toBe("scout.discover:ok");
    expect(prompts.filter((entry) => entry.role === "scout")).toHaveLength(2);
    expect(prompts.filter((entry) => entry.role === "scout")[1]!.prompt).toContain(FOCUS_AREAS[1]!);
    expect(prompts.filter((entry) => entry.role === "scout")[1]!.prompt).toContain("Rolling cache breakpoints for long tool loops (credible)");
    expect(listFindings(db)).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'finding.duplicate'").get()!.n).toBeGreaterThanOrEqual(1);
    expect(db.prepare("SELECT value FROM settings WHERE key = 'scout.extraAreas'").get()!.value).toContain("context editing");
  });

  it("opens a pull request when it can, and records where it is", async () => {
    const db = memory();
    const { deps } = world({ scout: SCOUT, researcher: RESEARCH, designer: DESIGN, builder: BUILD, "red-team": REDTEAM_PASS }, { prUrl: "https://example.invalid/pull/99" });
    await drain(db, deps, 7);
    expect(listExperiments(db)[0]!.status).toBe("pr_open");
    expect(db.prepare("SELECT pr_url, pr_number, status FROM implementations").get()).toMatchObject({ pr_url: "https://example.invalid/pull/99", pr_number: 99, status: "pr_open" });
  });

  it("the Evaluator fails an experiment that does not reach its own threshold, and the lesson is kept", async () => {
    const db = memory();
    const { deps, published } = world({ scout: SCOUT, researcher: RESEARCH, designer: DESIGN, builder: BUILD, "red-team": REDTEAM_PASS },
      { experiment: bench({ "agent-loop": 980, rag: 500 }) });
    const ran = await drain(db, deps, 6);
    expect(ran).toContain("evaluate.benchmark:ok");
    expect(ran).not.toContain("redteam.review:ok");
    const experiment = listExperiments(db)[0]!;
    expect(experiment.status).toBe("failed");
    expect(experiment.failureReason).toMatch(/improved by 2\.00, below the 5/);
    expect(experiment.lessons).toMatch(/narrower variant/);
    expect(listHypotheses(db)[0]!.status).toBe("refuted");
    expect(published).toHaveLength(0);
    // The failure is what the next agent on this subject is told.
    expect(recallText(db, "rolling breakpoints billedCostPerTask agent-loop")).toMatch(/FAILED/);
  });

  it("the Red Team can stop an experiment the Evaluator passed", async () => {
    const db = memory();
    const { deps, published } = world({
      scout: SCOUT, researcher: RESEARCH, designer: DESIGN, builder: BUILD,
      "red-team": () => ({ verdict: "block", findings: [{ severity: "blocking", title: "Breaks the cache for callers with their own breakpoints", detail: "The new breakpoint is placed even when the caller marked the request." }], attemptsMade: ["read the diff"] }),
    });
    await drain(db, deps, 7);
    const experiment = listExperiments(db)[0]!;
    expect(experiment.status).toBe("rejected");
    expect(experiment.failureReason).toMatch(/Red Team: Breaks the cache/);
    expect(published).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM implementations").get()!.n).toBe(0);
  });

  it("a bare 'block' with nothing to point at does not block", async () => {
    const db = memory();
    const { deps } = world({ scout: SCOUT, researcher: RESEARCH, designer: DESIGN, builder: BUILD, "red-team": () => ({ verdict: "block", findings: [], attemptsMade: [] }) });
    await drain(db, deps, 7);
    expect(listExperiments(db)[0]!.status).toBe("pr_ready");
  });

  it("an experiment that edits the benchmark, CI or a version is rejected before it is measured", async () => {
    const db = memory();
    const { deps } = world({ scout: SCOUT, researcher: RESEARCH, designer: DESIGN, builder: BUILD }, { changed: ["packages/sdk-js/src/reduce-request.ts", "lab/autolab/bench-workloads.ts"] });
    const ran = await drain(db, deps, 5);
    expect(ran).not.toContain("evaluate.benchmark:ok");
    expect(listExperiments(db)[0]!.status).toBe("rejected");
    expect(listExperiments(db)[0]!.failureReason).toMatch(/protected paths: lab\/autolab\/bench-workloads\.ts/);
  });

  it("a Builder that reports success without a commit, or leaves work uncommitted, has built nothing", async () => {
    const dbA = memory();
    const a = world({ scout: SCOUT, researcher: RESEARCH, designer: DESIGN, builder: () => ({ summary: "done", filesChanged: [], committed: false }) });
    await drain(dbA, a.deps, 4);
    expect(listExperiments(dbA)[0]!.failureReason).toMatch(/no new commit/);
    const dbB = memory();
    const b = world({ scout: SCOUT, researcher: RESEARCH, designer: DESIGN, builder: BUILD }, { clean: false });
    await drain(dbB, b.deps, 4);
    expect(listExperiments(dbB)[0]!.failureReason).toMatch(/uncommitted/);
  });

  it("research resting only on speculation is not credible, whatever the Researcher says", async () => {
    const db = memory();
    const { deps } = world({
      scout: SCOUT,
      researcher: () => ({ ...RESEARCH(), evidence: [{ claim: "It should work.", basis: "speculative" }] }),
    });
    const ran = await drain(db, deps, 3);
    expect(listFindings(db)[0]!.status).toBe("not_credible");
    expect(ran).not.toContain("design.hypothesise:ok");
  });

  it("an agent failure is retried, and a task that keeps failing ends dead without stopping the lab", async () => {
    const db = memory();
    let attempts = 0;
    const { deps } = world({ scout: () => { attempts += 1; return new Error("provider overloaded"); } });
    const ran = await drain(db, deps, 6);
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(ran.filter((entry) => entry === "scout.discover:failed").length).toBeGreaterThanOrEqual(2);
    expect(listTasks(db, { status: "dead" }).length).toBeGreaterThanOrEqual(1);
    // The lab carries on: the next scouting task was generated.
    expect(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE kind = 'scout.discover'").get()!.n).toBeGreaterThanOrEqual(2);
  });
});

describe("the Evaluator's rule", () => {
  const hypothesis = {
    id: "h", statement: "billedCostPerTask on agent-loop falls by at least 5%", proposedChange: "x", metric: "billedCostPerTask", threshold: 5,
    guardrails: ["g"], benchmarkRequirements: ["workload:agent-loop"], priority: 50, status: "testing" as const, createdBy: "designer", createdAt: T0,
  };
  const ok = [{ name: "tests", ok: true, detail: "" }];

  it("passes only when the claimed metric clears its threshold and nothing else got worse", () => {
    expect(evaluate(hypothesis, bench({ "agent-loop": 1_000, rag: 500 }), bench({ "agent-loop": 900, rag: 500 }), ok).verdict).toBe("pass");
    expect(evaluate(hypothesis, bench({ "agent-loop": 1_000, rag: 500 }), bench({ "agent-loop": 960, rag: 500 }), ok).verdict).toBe("fail");
  });

  it("fails a change that helps its own workload and raises the bill on another", () => {
    const result = evaluate(hypothesis, bench({ "agent-loop": 1_000, rag: 500 }), bench({ "agent-loop": 800, rag: 520 }), ok);
    expect(result.verdict).toBe("fail");
    expect(result.reasons.join(" ")).toMatch(/billed cost per task on rag is 4\.00% HIGHER/);
  });

  it("fails on a red check, a broken prompt cache, more calls, more errors, or a different benchmark version", () => {
    const base = bench({ "agent-loop": 1_000 });
    const better = { "agent-loop": 800 };
    expect(evaluate(hypothesis, base, bench(better), [{ name: "tests", ok: false, detail: "2 failed" }]).reasons.join(" ")).toMatch(/checks failed: tests/);
    expect(evaluate(hypothesis, base, bench(better, { cacheSafe: false }), ok).reasons.join(" ")).toMatch(/prompt cache is no longer safe/);
    expect(evaluate(hypothesis, base, bench(better, { apiCalls: 60 }), ok).reasons.join(" ")).toMatch(/more API calls/);
    expect(evaluate(hypothesis, base, bench(better, { errorRate: 0.1 }), ok).reasons.join(" ")).toMatch(/error rate rose/);
    expect(evaluate(hypothesis, base, bench(better, {}, "v2"), ok).reasons.join(" ")).toMatch(/benchmark versions differ/);
    expect(evaluate({ ...hypothesis, benchmarkRequirements: ["workload:nope"] }, base, bench(better), ok).reasons.join(" ")).toMatch(/no workload "nope"/);
  });

  it("holds a change to what the model reads until quality has been measured", () => {
    const result = evaluate({ ...hypothesis, benchmarkRequirements: ["workload:agent-loop", "needs-quality-gate"] }, bench({ "agent-loop": 1_000 }), bench({ "agent-loop": 800 }), ok);
    expect(result.verdict).toBe("held");
    expect(result.reasons.join(" ")).toMatch(/quality gate/);
  });

  it("reads cacheReadShare in percentage points, higher is better", () => {
    const share = { ...hypothesis, metric: "cacheReadShare", threshold: 10 };
    expect(evaluate(share, bench({ "agent-loop": 1_000 }, { cacheReadShare: 0.5 }), bench({ "agent-loop": 1_000 }, { cacheReadShare: 0.65 }), ok).verdict).toBe("pass");
    expect(evaluate(share, bench({ "agent-loop": 1_000 }, { cacheReadShare: 0.5 }), bench({ "agent-loop": 1_000 }, { cacheReadShare: 0.55 }), ok).verdict).toBe("fail");
  });
});

describe.skipIf(!sqliteAvailable())("the orchestrator", () => {
  const scheduling = { baselineRef: () => "base000", createWorktree: (id: string) => ({ worktree: `/w/${id}`, branch: `autolab/${id}` }) };

  it("generates work when the queue is empty and starts workers only within its limits", () => {
    const db = memory();
    const started: RoleId[][] = [];
    const result = tick(db, scheduling, (roles) => { started.push(roles); return true; }, T0);
    expect(result.generated.scouted).toBe(true);
    expect(result.generated.maintained).toBe(true);
    // Two tasks are ready (scout, maintainer) and two worker slots exist.
    expect(result.started).toBe(2);
    expect(orchestratorState(db, later(10)).alive).toBe(true);
    expect(orchestratorState(db, later(500)).alive).toBe(false);
  });

  it("stops starting agent work once the day's budget or run limit is reached, and says why once", () => {
    const db = memory();
    saveConfig(db, { dailyBudgetUsd: 1 });
    const task = enqueue(db, { kind: "scout.discover", role: "scout", title: "spend" }, T0).task;
    claim(db, "w", ["scout"], T0);
    complete(db, task.id, "w", {}, { costUsd: 1.5 }, later(1));
    enqueue(db, { kind: "scout.discover", role: "scout", title: "next" }, later(2));
    const allowed = startableRoles(db, loadConfig(db), later(3));
    expect(allowed.roles).toEqual(["evaluator", "maintainer"]); // code roles cost nothing and still run
    expect(allowed.reason).toMatch(/daily budget/);
    const first = tick(db, scheduling, () => true, later(4));
    tick(db, scheduling, () => true, later(5));
    expect(first.heldBack).toMatch(/daily budget/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'orchestrator.held'").get()!.n).toBe(1);
    // The next day the budget is fresh.
    expect(startableRoles(db, loadConfig(db), "2026-11-25T00:00:01.000Z").roles).toContain("scout");
    saveConfig(db, { dailyBudgetUsd: 100, dailyAgentRuns: 1 });
    expect(startableRoles(db, loadConfig(db), later(6)).reason).toMatch(/daily limit/);
  });

  it("starts nothing while paused, and at most one agent at a time by default", () => {
    const db = memory();
    saveConfig(db, { paused: true });
    expect(tick(db, scheduling, () => true, T0).started).toBe(0);
    expect(queueCounts(db).queued).toBe(0); // paused: no work is generated either
    saveConfig(db, { paused: false });
    enqueue(db, { kind: "scout.discover", role: "scout", title: "a" }, T0);
    enqueue(db, { kind: "research.investigate", role: "researcher", title: "b" }, T0);
    claim(db, "w1", ["scout"], T0);
    expect(startableRoles(db, loadConfig(db), T0).roles).toEqual(["evaluator", "maintainer"]);
    expect(DEFAULT_CONFIG.maxAgentWorkers).toBe(1);
  });

  it("a worker claims one task, runs it and records the outcome; a crash is recorded and retried", async () => {
    const db = memory();
    const { deps } = world({ scout: SCOUT });
    enqueue(db, { kind: "scout.discover", role: "scout", title: "go", payload: { focus: "x" } }, T0);
    const ran = await workOnce(db, "worker-1", ["scout"], deps);
    expect(ran!.kind).toBe("scout.discover");
    expect(getTask(db, ran!.id)!.status).toBe("succeeded");
    expect(listFindings(db)).toHaveLength(1);
    expect(await workOnce(db, "worker-1", ["scout"], deps)).toBeUndefined();

    const crashing: PipelineDeps = { ...deps, runAgent: () => { throw new Error("worker exploded"); } };
    const queued = enqueue(db, { kind: "scout.discover", role: "scout", title: "boom", payload: { focus: "y" } }).task;
    await workOnce(db, "worker-2", ["scout"], crashing);
    expect(getTask(db, queued.id)!.status).toBe("queued");
    expect(getTask(db, queued.id)!.error).toMatch(/worker exploded/);
  });

  it("every task kind has exactly one role, and no agent role is given more than it needs", () => {
    for (const kind of ["scout.discover", "research.investigate", "design.hypothesise", "build.implement", "redteam.review", "evaluate.benchmark", "pr.prepare", "maintain.monitor"]) {
      expect(roleForKind(kind), kind).toBeDefined();
    }
    expect(ROLE_IDS).toHaveLength(7);
    // Only the Builder may edit; only the Builder and the Red Team may run commands; nobody may push or merge.
    for (const id of ROLE_IDS) {
      const role = ROLES[id];
      const canEdit = role.tools.includes("Edit") || role.tools.includes("Write");
      expect(canEdit, id).toBe(id === "builder");
      expect(role.shell.length > 0, id).toBe(id === "builder" || id === "red-team");
      expect(role.shell.join(" ")).not.toMatch(/push|merge|gh |rm |curl|npm publish/);
      expect(role.budgetUsd).toBeLessThanOrEqual(6);
    }
    expect(ROLES.evaluator.runtime).toBe("code");
    expect(ROLES.maintainer.runtime).toBe("code");
    expect(ROLES["red-team"].tools).not.toContain("Edit");
  });
});

describe.skipIf(!sqliteAvailable())("the dashboard and the validated-optimisation count", () => {
  it("an empty lab shows zeros and an empty log, not examples", () => {
    const data = dashboardData(memory(), T0) as Record<string, any>;
    expect(data.orchestrator.alive).toBe(false);
    expect(data.performance.validatedThisWeek).toBe(0);
    expect(data.performance.validatedTotal).toBe(0);
    expect(data.research.recent).toEqual([]);
    expect(data.activity).toEqual([]);
    expect(data.workforce).toHaveLength(7);
    for (const worker of data.workforce) expect(worker.state).toBe("idle");
  });

  it("counts an optimisation only once a human has merged it; an open pull request is 'awaiting approval'", async () => {
    const db = memory();
    let merged = false;
    const base = world({ scout: SCOUT, researcher: RESEARCH, designer: DESIGN, builder: BUILD, "red-team": REDTEAM_PASS }, { prUrl: "https://example.invalid/pull/7" });
    const deps: PipelineDeps = { ...base.deps, isMerged: () => merged };
    await drain(db, deps, 7);

    let data = dashboardData(db) as Record<string, any>;
    expect(data.performance.validatedTotal).toBe(0); // evaluated, challenged, PR open: still not counted
    expect(data.performance.awaitingApproval).toBe(1);
    expect(data.engineering.byStatus).toEqual({ pr_open: 1 });
    expect(data.experiments.byStatus).toEqual({ pr_open: 1 });
    expect(data.workforce.find((worker: any) => worker.role === "builder").succeeded).toBe(1);
    expect(data.activity.length).toBeGreaterThan(10);

    // The Maintainer sees nothing merged yet...
    const { runTask } = await import("./pipeline.js");
    const monitor = (): ReturnType<typeof runTask> => {
      const task = enqueue(db, { kind: "maintain.monitor", role: "maintainer", title: "monitor" }).task;
      claim(db, "m", ["maintainer"], new Date(Date.now() + 1_000).toISOString());
      return runTask(db, { ...task, status: "running" }, deps);
    };
    await monitor();
    expect(validatedOptimisations(db)).toEqual([]);

    // ...then a human merges the pull request, and the next monitoring pass records it.
    merged = true;
    await monitor();
    const validated = validatedOptimisations(db);
    expect(validated).toHaveLength(1);
    expect(validated[0]!.measuredImprovement).toBeCloseTo(10, 6);
    expect(validated[0]!.costUnitsSaved).toBe(100); // 1,000 -> 900 on agent-loop, rag unchanged
    expect(validated[0]!.basis).toBe("SIMULATOR");
    data = dashboardData(db) as Record<string, any>;
    expect(data.performance.validatedTotal).toBe(1);
    expect(data.performance.validatedThisWeek).toBe(1);
    expect(data.performance.awaitingApproval).toBe(0);
    expect(listExperiments(db)[0]!.status).toBe("merged");
  });

  it("weeks start on Monday (UTC)", () => {
    expect(weekOf("2026-11-25T10:00:00.000Z")).toBe("2026-11-23");
    expect(weekOf("2026-11-23T00:00:00.000Z")).toBe("2026-11-23");
    expect(weekOf("2026-11-29T23:59:59.000Z")).toBe("2026-11-23");
    expect(weekOf("2026-11-30T00:00:00.000Z")).toBe("2026-11-30");
  });
});

describe("how an agent is run", () => {
  it("every agent runs with a schema, a dollar ceiling and only its own tools, and never with permission checks bypassed", () => {
    for (const id of ROLE_IDS.filter((role) => ROLES[role].runtime === "agent")) {
      const args = agentArguments(ROLES[id]);
      const value = (name: string): string => args[args.indexOf(name) + 1]!;
      expect(value("--permission-mode"), id).toBe("dontAsk");
      expect(args.join(" "), id).not.toMatch(/bypassPermissions|dangerously/);
      expect(Number(value("--max-budget-usd")), id).toBe(ROLES[id].budgetUsd);
      expect(JSON.parse(value("--json-schema")), id).toEqual(ROLES[id].outputSchema);
      expect(value("--tools").split(","), id).toEqual(ROLES[id].tools);
      expect(args, id).toContain("--no-session-persistence");
    }
    // The read-only roles get no shell at all.
    for (const id of ["scout", "researcher", "designer"] as const) {
      expect(agentArguments(ROLES[id]).join(" ")).not.toContain("Bash");
    }
    expect(agentArguments(ROLES.builder)).toContain("Bash(git commit:*)");
    expect(agentArguments(ROLES.builder).join(" ")).not.toMatch(/git push|gh pr/);
  });
});

