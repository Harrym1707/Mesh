import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PathName, Phase, Row, RunRow, TokenClasses } from "../../scripts/sandbox/types.js";
import { publishedPrice } from "../../scripts/sandbox/usage.js";
import { agentArguments, usageLimitOf } from "./agent-runner.js";
import { dashboardData, validatedOptimisations, weekOf } from "./dashboard.js";
import { newestDefaultMesh, section, writeDeadEnd } from "./env.js";
import {
  findDuplicateFinding, getHypothesis, hypothesisProblems, listExperiments, listFindings, listHypotheses, recall, recallText,
  recordFinding, similarity,
} from "./knowledge.js";
import { DEFAULT_CONFIG, loadConfig, orchestratorState, saveConfig, startableRoles, tick, workOnce } from "./orchestrator.js";
import {
  PROTECTED_PATHS, activeHold, comparableRows, generateWork, latestDiagnosis, nextSandboxStart, proposeLever, sandboxAllowance, setHold,
  type AgentResult, type CheckResult, type DeadEnd, type PipelineDeps, type SandboxRequest, type SandboxResult,
} from "./pipeline.js";
import { backoffSeconds, claim, complete, defer, enqueue, fail, getTask, heartbeat, listTasks, queueCounts, reapStalled, spendToday } from "./queue.js";
import { ROLES, ROLE_IDS, roleForKind, type RoleId } from "./roles.js";
import { CONTROL_WORKLOAD, MIN_PAIRS, costByClass, diagnose, effectOf, judge, judgeRules, renderDiagnosis, roundsAttempted, type Weights } from "./sandbox-read.js";
import { openStore, setSetting, sqliteAvailable, type Database } from "./store.js";

const BENCHMARK_METRICS = ["billedCostPerTask"] as const;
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
// Sandbox rows, made up for these tests. No model is called anywhere in this file.
// ---------------------------------------------------------------------------

const MODEL = "claude-haiku-4-5";
const BASE = "base00000000000000000000";
const REGISTRY = [
  { id: "coding-fix", workload: "coding agent", weight: 25 },
  { id: "doc-qa", workload: "document Q&A", weight: 12 },
  { id: "lean-control", workload: "already lean", weight: 6 },
];
const RULES = [
  { id: "rule-secrets", workload: "keeping the rules", weight: 0 },
  { id: "rule-hook", workload: "keeping the rules", weight: 0 },
];
const WEIGHTS: Weights = { byWorkload: { "coding agent": 25, "document Q&A": 12, "already lean": 6 }, total: 43 };
const none = { cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };

/** What one run of a workload is billed for on the plain path, by phase. */
const SHAPE: Record<string, Record<Phase, TokenClasses>> = {
  "coding agent": {
    first: { input: 1_000, output: 800, cacheRead: 0, cacheWrite5m: 200_000, cacheWrite1h: 0 },
    repeat: { input: 1_000, output: 800, cacheRead: 200_000, cacheWrite5m: 0, cacheWrite1h: 0 },
  },
  "document Q&A": { first: { input: 30_000, output: 300, ...none }, repeat: { input: 30_000, output: 300, ...none } },
  "keeping the rules": { first: { input: 500, output: 100, ...none }, repeat: { input: 500, output: 100, ...none } },
  "already lean": { first: { input: 400, output: 100, ...none }, repeat: { input: 400, output: 100, ...none } },
};

let serial = 0;

function runRow(input: {
  task: string; workload: string; round: string; path: PathName; phase: Phase;
  factor?: number; pass?: boolean; at?: string; build?: string; claudeVersion?: string; tokenReminder?: "natural" | "off";
}): RunRow {
  const base = SHAPE[input.workload]![input.phase];
  const factor = input.factor ?? 1;
  const tokens: TokenClasses = {
    input: Math.round(base.input * factor), output: base.output, cacheRead: Math.round(base.cacheRead * factor),
    cacheWrite5m: Math.round(base.cacheWrite5m * factor), cacheWrite1h: 0,
  };
  const usd = publishedPrice(MODEL, tokens);
  if (usd === null) throw new Error("the test model has no published price");
  serial += 1;
  return {
    schema: 2, kind: "run", at: input.at ?? new Date(Date.parse(T0) + serial * 1000).toISOString(), round: input.round, draw: 1,
    task: input.task, workload: input.workload, path: input.path, phase: input.phase, model: MODEL, claudeVersion: input.claudeVersion ?? "2.0.0",
    mesh: { version: "0.0.0", build: input.build ?? "dev", bin: "/x/main.ts", policy: "default" },
    conditions: { tokenReminder: input.tokenReminder ?? "natural", cacheTag: true },
    usage: { [MODEL]: { ...tokens, usd } }, costUsd: usd, turns: 3, durationMs: 1_000, pass: input.pass ?? true, detail: "", error: null,
    ...(input.path === "mesh" ? { meshLedger: { requests: 3, levers: factor < 1 ? { "test-lever": 3 } : {} } } : {}),
  };
}

type RowOptions = { pass?: (round: number, phase: Phase) => boolean; at?: string; build?: string; claudeVersion?: string; only?: PathName };

/** `rounds` rounds of one task on both paths in both phases. The MESH path costs `factor` times the plain one, give or take a little. */
function roundsOf(task: { id: string; workload: string }, rounds: number, factor: number, options: RowOptions = {}): Row[] {
  const rows: Row[] = [];
  for (let index = 0; index < rounds; index += 1) {
    serial += 1;
    const round = `round-${serial}`;
    const shared = { task: task.id, workload: task.workload, round, ...(options.at ? { at: options.at } : {}), ...(options.build ? { build: options.build } : {}), ...(options.claudeVersion ? { claudeVersion: options.claudeVersion } : {}) };
    for (const phase of ["first", "repeat"] as const) {
      rows.push(runRow({ ...shared, path: "passthrough", phase }));
      if (options.only !== "passthrough") rows.push(runRow({ ...shared, path: "mesh", phase, factor: factor * (1 + 0.002 * (index % 3)), pass: options.pass?.(index, phase) ?? true }));
    }
  }
  return rows;
}

const handRows = (): Row[] => REGISTRY.flatMap((task) => roundsOf(task, 4, 1, { build: "checkout@abc1234" }));
const arm = (factors: Record<string, number>, rounds = 4, options: RowOptions = {}): Row[] =>
  REGISTRY.flatMap((task) => roundsOf(task, rounds, factors[task.workload] ?? 1, options));

describe("reading the sandbox's rows: where the cost sits", () => {
  it("splits a run's cost by token class, and the parts add up to the bill", () => {
    const row = runRow({ task: "coding-fix", workload: "coding agent", round: "x", path: "passthrough", phase: "repeat" });
    const parts = costByClass(row)!;
    expect(parts.input + parts.cacheWrite + parts.cacheRead + parts.output).toBeCloseTo(row.costUsd!, 10);
    expect(parts.cacheRead).toBeGreaterThan(parts.input);
    expect(parts.cacheWrite).toBe(0);
  });

  it("ranks the heaviest bucket of the heaviest-weighted workload first, never targets the control, and says what it cannot measure", () => {
    const diagnosis = diagnose({ rows: handRows(), weights: WEIGHTS, at: T0 });
    expect(diagnosis.runs).toBe(48);
    expect(diagnosis.workloads[0]!.workload).toBe("coding agent");
    expect(diagnosis.workloads[0]!.phases.repeat!.path).toBe("passthrough");
    expect(diagnosis.targets[0]).toMatchObject({ workload: "coding agent", costClass: "cacheRead", phase: "repeat" });
    expect(diagnosis.targets[0]!.classShare).toBeCloseTo(0.8, 2);
    expect(diagnosis.targets[0]!.score).toBeCloseTo((25 / 43) * 0.8, 2);
    expect(diagnosis.targets[1]).toMatchObject({ workload: "document Q&A", costClass: "input" });
    expect(diagnosis.targets.some((target) => target.workload === CONTROL_WORKLOAD)).toBe(false);
    const unmeasured = diagnosis.unmeasured.map((entry) => entry.workload);
    expect(unmeasured).toEqual(expect.arrayContaining(["multi-agent", "codebase question", "browsing agent", "structured extraction"]));
    expect(unmeasured).not.toContain("coding agent");
    expect(diagnosis.meshBuilds).toEqual(["0.0.0 checkout@abc1234"]);

    const text = renderDiagnosis(diagnosis);
    expect(text).toMatch(/coding agent {3}weight 25/);
    expect(text).toMatch(/cache reads 80%/);
    expect(text).toMatch(/levers that acted: none of 12 requests/);
    expect(text).toMatch(/Not measured, because the sandbox has no rows for them/);
  });

  it("with no rows it names no target and says how to get some", () => {
    const diagnosis = diagnose({ rows: [], weights: WEIGHTS, at: T0 });
    expect(diagnosis.targets).toEqual([]);
    expect(diagnosis.notes.join(" ")).toMatch(/pnpm sandbox/);
  });

  it("leaves out rows taken under other conditions than the newest row's", () => {
    const old = runRow({ task: "coding-fix", workload: "coding agent", round: "old", path: "passthrough", phase: "repeat", tokenReminder: "off", at: "2026-11-01T00:00:00.000Z" });
    const diagnosis = diagnose({ rows: [old, ...handRows()], weights: WEIGHTS, at: T0 });
    expect(diagnosis.runs).toBe(48);
    expect(diagnosis.notes.join(" ")).toMatch(/1 rows taken under other conditions/);
  });
});

describe("the judgement: a candidate against main, from sandbox rows only", () => {
  const stat = (medianPercent: number, q1: number, q3: number, pairs = 4) => ({ pairs, medianPercent, q1, q3, noise: false, fewPairs: pairs < 4, setAside: 0, meshWarm: 0, meshCold: 0 });

  it("calls a difference only when the interquartile ranges are apart and the saving is at least a point", () => {
    expect(effectOf(stat(-8, -8.5, -7.5), stat(0, -0.2, 0.2))).toMatchObject({ effect: "cheaper", differencePoints: -8 });
    expect(effectOf(stat(-0.6, -0.7, -0.5), stat(0, -0.1, 0.1)).effect).toBe("noise"); // apart, but under a point
    expect(effectOf(stat(-3, -6, 0.1), stat(0, -0.2, 0.2)).effect).toBe("noise"); // the ranges overlap
    expect(effectOf(stat(2, 1.5, 2.5), stat(0, -0.2, 0.2)).effect).toBe("dearer");
    expect(effectOf(stat(-8, -8.5, -7.5, MIN_PAIRS - 1), stat(0, -0.2, 0.2)).effect).toBe("too-few");
  });

  it("passes the cheap first look only when the targeted workload is cheaper beyond the noise", () => {
    const main = arm({});
    const good = judge({ candidateRows: arm({ "coding agent": 0.9 }), mainRows: main, target: "coding agent", scope: "target", weights: WEIGHTS });
    expect(good).toMatchObject({ verdict: "pass", scope: "target", basis: "SANDBOX" });
    expect(good.lines).toHaveLength(2);
    expect(good.lines.every((line) => line.effect === "cheaper" && line.differencePoints! < -5)).toBe(true);

    const nothing = judge({ candidateRows: arm({}), mainRows: main, target: "coding agent", scope: "target", weights: WEIGHTS });
    expect(nothing.verdict).toBe("fail");
    expect(nothing.reasons.join(" ")).toMatch(/no saving beyond the noise on "coding agent"/);

    const few = judge({ candidateRows: arm({ "coding agent": 0.9 }, 3), mainRows: main, target: "coding agent", scope: "target", weights: WEIGHTS });
    expect(few.verdict).toBe("inconclusive");
    expect(few.reasons.join(" ")).toMatch(/too few like-for-like pairs/);
  });

  it("fails a saving that breaks the answer", () => {
    const broken = arm({ "coding agent": 0.9 }, 4, { pass: (round, phase) => !(round === 1 && phase === "repeat") });
    const verdict = judge({ candidateRows: broken, mainRows: arm({}), target: "coding agent", scope: "target", weights: WEIGHTS });
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reasons.join(" ")).toMatch(/pass rate fell on "coding agent" \(repeat\): the candidate passed 3 of 4 through MESH, main 4 of 4/);
  });

  it("the full round passes a lever that is cheaper on its workload and harms nothing, and puts a weighted figure on it", () => {
    const verdict = judge({ candidateRows: arm({ "coding agent": 0.9 }), mainRows: arm({}), target: "coding agent", scope: "full", weights: WEIGHTS });
    expect(verdict.verdict).toBe("pass");
    expect(verdict.lines).toHaveLength(6);
    expect(verdict.weightedDifferencePoints!).toBeLessThan(-3);
  });

  it("the full round fails a lever that costs more anywhere, the already-lean control included", () => {
    const verdict = judge({ candidateRows: arm({ "coding agent": 0.9, "already lean": 1.05 }), mainRows: arm({}), target: "coding agent", scope: "full", weights: WEIGHTS });
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reasons.join(" ")).toMatch(/"already lean" \((first|repeat)\) costs more/);
  });

  it("the full round makes no call while a weighted workload is unmeasured", () => {
    const candidate = arm({ "coding agent": 0.9 }).filter((row) => row.workload !== "document Q&A");
    const verdict = judge({ candidateRows: candidate, mainRows: arm({}), target: "coding agent", scope: "full", weights: WEIGHTS });
    expect(verdict.verdict).toBe("inconclusive");
    expect(verdict.weightedDifferencePoints).toBeNull();
  });

  it("reuses main's rows only when they were taken the same way and recently", () => {
    const task = REGISTRY[0]!;
    const now = new Date("2026-11-29T12:00:00.000Z");
    const candidate = roundsOf(task, 2, 0.9, { at: "2026-11-29T11:00:00.000Z" });
    const fresh = roundsOf(task, 2, 1, { at: "2026-11-28T11:00:00.000Z" });
    const old = roundsOf(task, 2, 1, { at: "2026-11-10T11:00:00.000Z" });
    const otherVersion = roundsOf(task, 2, 1, { at: "2026-11-28T11:00:00.000Z", claudeVersion: "1.9.0" });
    expect(comparableRows([...fresh, ...old, ...otherVersion], candidate, now, 7)).toEqual(fresh);
    expect(comparableRows([...fresh, ...old, ...otherVersion], [], now, 7)).toHaveLength(16);
    expect(roundsAttempted(fresh, "coding-fix")).toBe(2);
    expect(roundsAttempted(fresh, "doc-qa")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The whole loop, with stand-ins for the build agent, git and the sandbox
// ---------------------------------------------------------------------------

type World = {
  db: Database; deps: PipelineDeps; arms: Map<string, Row[]>; calls: SandboxRequest[]; prompts: string[];
  published: string[]; deadEnds: { entry: DeadEnd; markdown: string }[]; merged: Set<string>; checksRun: () => number;
};

const BUILT = {
  lever: "rolling cache breakpoint", hypothesis: "A breakpoint that follows the tool loop makes the coding agent 8% cheaper than main",
  expectedSavingPercent: 8, summary: "Moves the cache breakpoint forward each turn.", filesChanged: ["packages/sdk-js/src/lever.ts"], committed: true,
};

function world(options: {
  hand?: Row[];
  /** What the candidate's MESH path costs against the plain path, by workload. Main is always 1. */
  factor?: Record<string, number>;
  candidatePass?: (workload: string, round: number, phase: Phase) => boolean;
  build?: (prompt: string) => Record<string, unknown> | AgentResult | undefined;
  changed?: string[];
  checks?: CheckResult[];
  /** The sandbox's tasks; the two rule tasks are added with [...REGISTRY, ...RULES]. */
  tasks?: typeof REGISTRY;
  /** Return a result to stand in for the stand-in sandbox on this call. */
  sandbox?: (request: SandboxRequest, w: World) => SandboxResult | undefined;
  config?: Partial<typeof DEFAULT_CONFIG>;
} = {}): World {
  const db = memory();
  const registry = options.tasks ?? REGISTRY;
  const hand = options.hand ?? handRows();
  const arms = new Map<string, Row[]>();
  const calls: SandboxRequest[] = [];
  const prompts: string[] = [];
  const published: string[] = [];
  const deadEnds: { entry: DeadEnd; markdown: string }[] = [];
  const merged = new Set<string>();
  let checksRun = 0;
  const w = { db, arms, calls, prompts, published, deadEnds, merged, checksRun: () => checksRun } as World;
  w.deps = {
    repositoryRoot: "/repo",
    runAgent: async (_role, prompt) => {
      prompts.push(prompt);
      const answer = options.build?.(prompt) ?? BUILT;
      if (typeof (answer as { ok?: unknown }).ok === "boolean") return answer as AgentResult;
      return { ok: true, output: answer as Record<string, unknown>, usage: { costUsd: 1.2 } };
    },
    baselineRef: () => BASE,
    createWorktree: (id) => ({ worktree: `/wt/${id}`, branch: `autolab/${id}` }),
    headRef: (worktree) => `head-${worktree.split("/").pop()}`,
    isClean: () => true,
    changedFiles: () => options.changed ?? ["packages/sdk-js/src/lever.ts"],
    runChecks: () => { checksRun += 1; return options.checks ?? [{ name: "install and build", ok: true, detail: "" }, { name: "tests", ok: true, detail: "" }]; },
    baselineCheckout: (ref) => `/baselines/${ref.slice(0, 12)}`,
    meshEntry: (root) => `${root}/packages/cli/src/main.ts`,
    sandboxRows: () => ({ rows: [...hand, ...[...arms.values()].flat()], meshRows: hand, sources: ["/hand/runs.jsonl"] }),
    sandboxStamp: () => `${hand.length}:${[...arms.values()].reduce((sum, rows) => sum + rows.length, 0)}`,
    sandboxTasks: () => registry,
    armDirectory: (name) => `/arms/${name}`,
    armRows: (directory) => [...(arms.get(directory) ?? [])],
    runSandbox: async (request) => {
      calls.push(request);
      const replaced = options.sandbox?.(request, w);
      if (replaced !== undefined) return replaced;
      const rows = arms.get(request.out) ?? [];
      for (const id of request.tasks) {
        const task = registry.find((entry) => entry.id === id)!;
        const candidate = request.arm === "candidate";
        rows.push(...roundsOf(task, request.rounds, candidate ? options.factor?.[task.workload] ?? 1 : 1, {
          at: new Date().toISOString(),
          ...(candidate && options.candidatePass ? { pass: (round: number, phase: Phase) => options.candidatePass!(task.workload, round, phase) } : {}),
        }));
      }
      arms.set(request.out, rows);
      return { stopped: "finished", message: "" };
    },
    publish: (experiment, body) => {
      published.push(body);
      return { pushed: true, compareUrl: `https://example.test/compare/main...${experiment.branch}`, bodyPath: `/pr/${experiment.id}.md`, note: "branch pushed for the Command Center" };
    },
    recordDeadEnd: (entry, markdown) => { deadEnds.push({ entry, markdown }); return { path: "/brain/product/lab-dead-ends.md", note: "appended" }; },
    leverRanking: () => "RANKING: 1. Getting the prompt cache to hit",
    isMerged: (ref) => merged.has(ref),
  };
  saveConfig(db, { sandboxFromHour: 0, sandboxToHour: 0, sandboxRunsPerHour: 10_000, dailySandboxRuns: 10_000, dailyAgentRuns: 100, dailyBudgetUsd: 1_000, ...options.config });
  return w;
}

const OPEN = ["planned", "building", "built", "evaluating", "approved"];
const settled = (w: World, count = 1): boolean => listExperiments(w.db).filter((entry) => !OPEN.includes(entry.status)).length >= count;

/** Run the loop as the daemon and its workers would, one task at a time, until nothing can start or `until` holds. */
async function drive(w: World, options: { until?: () => boolean; at?: string; limit?: number } = {}): Promise<void> {
  for (let step = 0; step < (options.limit ?? 200); step += 1) {
    if (options.until?.()) return;
    const config = loadConfig(w.db);
    generateWork(w.db, w.deps, config, options.at);
    const { roles } = startableRoles(w.db, config, options.at);
    if ((await workOnce(w.db, "w1", roles, w.deps, options.at)) === undefined) return;
  }
  throw new Error("the loop did not settle");
}

describe.skipIf(!sqliteAvailable())("the loop, end to end with a stand-in builder and a stand-in sandbox", () => {
  it("diagnoses, builds one lever, judges it on its own workload first and then on every workload, and hands a pass to the Command Center", async () => {
    const w = world({ factor: { "coding agent": 0.9 } });
    await drive(w, { until: () => settled(w) });
    const [experiment] = listExperiments(w.db);

    expect(latestDiagnosis(w.db)!.targets[0]).toMatchObject({ workload: "coding agent", costClass: "cacheRead" });
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]).toMatch(/THE BUCKET TO SHRINK: cache reads on the "coding agent" workload/);
    expect(w.prompts[0]).toMatch(/Where the cost sits, from 48 sandbox runs/);
    expect(w.prompts[0]).toContain("RANKING: 1. Getting the prompt cache to hit");
    expect(w.prompts[0]).toMatch(/You may not edit: scripts\/sandbox\//);

    // Cheap first: only the targeted task, the two arms in turn; then the rest.
    expect(w.calls.slice(0, 4).map((call) => `${call.arm}:${call.tasks.join(",")}`)).toEqual(["candidate:coding-fix", "main:coding-fix", "candidate:coding-fix", "main:coding-fix"]);
    expect(w.calls.slice(4).map((call) => `${call.arm}:${call.tasks.join(",")}`)).toEqual(["candidate:doc-qa,lean-control", "main:doc-qa,lean-control", "candidate:doc-qa,lean-control", "main:doc-qa,lean-control"]);
    expect(w.calls.every((call) => call.rounds === 2 && call.model === MODEL)).toBe(true);
    const candidateCall = w.calls.find((call) => call.arm === "candidate")!;
    const mainCall = w.calls.find((call) => call.arm === "main")!;
    expect(candidateCall.meshBin).toBe(`/wt/${experiment!.id}/packages/cli/src/main.ts`);
    expect(candidateCall.out).toBe(`/arms/${experiment!.id}`);
    expect(mainCall.meshBin).toBe("/baselines/base00000000/packages/cli/src/main.ts");
    expect(mainCall.out).toBe("/arms/main-base00000000");

    expect(experiment!.status).toBe("pr_ready");
    expect(experiment!.title).toBe("rolling cache breakpoint on coding agent");
    expect(experiment!.evaluation).toMatchObject({ verdict: "pass", scope: "full", basis: "SANDBOX", workload: "coding agent", candidateRuns: 48, mainRuns: 48 });
    expect((experiment!.evaluation as { measuredImprovement: number }).measuredImprovement).toBeGreaterThan(5);
    expect(getHypothesis(w.db, experiment!.hypothesisId)).toMatchObject({ status: "supported", proposedChange: "rolling cache breakpoint", threshold: 8 });
    expect(w.checksRun()).toBe(1);
    expect(w.deadEnds).toHaveLength(0);
    expect(w.published).toHaveLength(1);
    expect(w.published[0]).toMatch(/## Judged by the sandbox/);
    expect(w.published[0]).toMatch(/\| coding agent \| repeat \| -\d+\.\d% .* \| cheaper \| 4\/4 \/ 4\/4 \|/);
    expect(w.published[0]).toMatch(/Nothing was promoted on a simulated or replayed number/);
    expect(db_count(w.db, "implementations")).toBe(1);
  });

  it("starts one experiment at a time, and leaves a workload alone while its lever waits for review", async () => {
    const w = world({ factor: { "coding agent": 0.9 } });
    await drive(w, { until: () => listExperiments(w.db).length === 1 && w.calls.length >= 1 });
    expect(listExperiments(w.db)).toHaveLength(1);
    const during = generateWork(w.db, w.deps, loadConfig(w.db));
    expect(during.started).toBeUndefined();
    expect(during.idle).toMatch(/is (building|built|evaluating)/);

    await drive(w, { until: () => settled(w) });
    const next = generateWork(w.db, w.deps, loadConfig(w.db));
    expect(next.started).toBeDefined();
    const second = listExperiments(w.db).find((entry) => entry.id === next.started)!;
    expect(getHypothesis(w.db, second.hypothesisId)!.benchmarkRequirements).toContain("workload:document Q&A");
  });

  it("a lever the sandbox cannot tell from main fails on the cheap first look and goes on the dead-ends page with its numbers", async () => {
    const w = world();
    await drive(w, { until: () => settled(w) });
    const [experiment] = listExperiments(w.db);
    expect(experiment!.status).toBe("failed");
    expect(experiment!.failureReason).toMatch(/no saving beyond the noise/);
    expect(w.calls).toHaveLength(4); // the full round was never paid for
    expect(w.calls.every((call) => call.tasks.join(",") === "coding-fix")).toBe(true);
    expect(w.published).toHaveLength(0);
    expect(w.deadEnds).toHaveLength(1);
    expect(w.deadEnds[0]!.entry).toMatchObject({ verdict: "fail", workload: "coding agent", lever: "rolling cache breakpoint", candidateRuns: 16, mainRuns: 16, baselineRef: BASE });
    expect(w.deadEnds[0]!.markdown).toMatch(/· rolling cache breakpoint · "coding agent" · failed/);
    expect(w.deadEnds[0]!.markdown).toMatch(/no saving beyond the noise/);
    expect(w.deadEnds[0]!.markdown).toMatch(/\| coding agent \| repeat \| .*n=4\) \| .*n=4\) \| [+-]0\.0 pts \| noise \|/);

    // The bucket gets a second attempt, told what failed, and main is not measured again.
    await drive(w, { until: () => settled(w, 2) });
    expect(w.prompts[1]).toMatch(/ALREADY TRIED ON THIS WORKLOAD AND FAILED/);
    expect(w.prompts[1]).toContain("rolling cache breakpoint on coding agent");
    expect(w.calls.slice(4).map((call) => call.arm)).toEqual(["candidate", "candidate"]);
    // After its attempts the loop moves to the next bucket, not round the same one for ever.
    const third = generateWork(w.db, w.deps, loadConfig(w.db));
    const hypothesis = getHypothesis(w.db, listExperiments(w.db).find((entry) => entry.id === third.started)!.hypothesisId)!;
    expect(hypothesis.benchmarkRequirements).toEqual(expect.arrayContaining(["workload:document Q&A", "class:input"]));
  });

  it("when the sandbox cannot make a call it adds rounds up to its limit, then records the lever as not shown", async () => {
    const w = world({
      config: { judgeMaxRounds: 6 },
      sandbox: (request, self) => {
        if (request.arm !== "candidate") return undefined;
        // The candidate's MESH path never completes: no like-for-like pairs.
        const rows = self.arms.get(request.out) ?? [];
        for (const id of request.tasks) rows.push(...roundsOf(REGISTRY.find((entry) => entry.id === id)!, request.rounds, 1, { only: "passthrough", at: new Date().toISOString() }));
        self.arms.set(request.out, rows);
        return { stopped: "finished", message: "" };
      },
    });
    await drive(w, { until: () => settled(w) });
    const [experiment] = listExperiments(w.db);
    expect(w.calls).toHaveLength(6);
    expect(experiment).toMatchObject({ status: "failed", retryJustified: true });
    expect(w.deadEnds[0]!.entry.verdict).toBe("inconclusive");
    expect(w.deadEnds[0]!.markdown).toMatch(/not shown/);
    expect(w.deadEnds[0]!.markdown).toMatch(/could not tell it from main in the rounds allowed/);
  });

  it("the full round stops a lever that is cheaper on its own workload but costs more on the already-lean control", async () => {
    const w = world({ factor: { "coding agent": 0.9, "already lean": 1.05 } });
    await drive(w, { until: () => settled(w) });
    const [experiment] = listExperiments(w.db);
    expect(w.calls).toHaveLength(8);
    expect(experiment!.status).toBe("failed");
    expect(experiment!.evaluation).toMatchObject({ verdict: "fail", scope: "full" });
    expect(experiment!.failureReason).toMatch(/"already lean" \((first|repeat)\) costs more/);
    expect(w.deadEnds).toHaveLength(1);
    expect(w.published).toHaveLength(0);
  });

  it("the full round stops a lever that lowers any workload's pass rate", async () => {
    const w = world({ factor: { "coding agent": 0.9 }, candidatePass: (workload, round, phase) => !(workload === "document Q&A" && round === 0 && phase === "repeat") });
    await drive(w, { until: () => settled(w) });
    expect(listExperiments(w.db)[0]!.failureReason).toMatch(/pass rate fell on "document Q&A" \(repeat\)/);
    expect(w.published).toHaveLength(0);
  });

  it("a usage limit in the build stops everything that uses the login until it lifts, and is never retried into", async () => {
    let limited = true;
    const w = world({
      factor: { "coding agent": 0.9 },
      build: () => (limited ? { ok: false, error: "the login is at its usage limit", retryable: true, usage: {}, limit: "You've hit your session limit · resets 1am (Europe/London)" } : undefined),
    });
    await drive(w);
    expect(w.prompts).toHaveLength(1); // one start, not forty-nine
    const hold = activeHold(w.db)!;
    expect(Date.parse(hold.until)).toBeGreaterThan(Date.now());
    expect(hold.reason).toMatch(/session limit/);
    const task = listTasks(w.db, { role: "build" })[0]!;
    expect(task).toMatchObject({ status: "queued", attempts: 0, runAfter: hold.until });
    expect(listExperiments(w.db)[0]!.status).toBe("building");
    const now = startableRoles(w.db, loadConfig(w.db));
    expect(now.roles).toEqual(["diagnose"]);
    expect(now.reason).toMatch(/holding until/);
    expect(orchestratorState(w.db).hold).toEqual(hold);

    limited = false;
    const after = new Date(Date.parse(hold.until) + 1_000).toISOString();
    expect(startableRoles(w.db, loadConfig(w.db), after).roles).toEqual(ROLE_IDS);
    await drive(w, { at: after, until: () => w.prompts.length === 2 });
    expect(w.prompts).toHaveLength(2);
    expect(listExperiments(w.db)[0]!.status).not.toBe("building");
  });

  it("a usage limit during a sandbox round holds the lab until the reset, then carries on from the rows already recorded", async () => {
    const reset = new Date(Date.now() + 3 * 3_600_000).toISOString();
    let hit = false;
    const w = world({
      factor: { "coding agent": 0.9 },
      sandbox: (request, self) => {
        if (hit || self.calls.length !== 2) return undefined;
        hit = true; // the second call (main) gets one round in before the login runs out
        self.arms.set(request.out, roundsOf(REGISTRY[0]!, 1, 1, { at: new Date().toISOString() }));
        return { stopped: "limit", message: "You've hit your session limit · resets 1am (Europe/London)", resetsAt: reset };
      },
    });
    await drive(w);
    expect(w.calls).toHaveLength(2);
    expect(activeHold(w.db)!.until).toBe(reset);
    expect(listTasks(w.db, { role: "judge" })[0]).toMatchObject({ status: "queued", attempts: 0, runAfter: reset });
    expect(startableRoles(w.db, loadConfig(w.db)).roles).toEqual(["diagnose"]);

    await drive(w, { at: new Date(Date.parse(reset) + 1_000).toISOString(), until: () => settled(w) });
    expect(roundsAttempted(w.arms.get("/arms/main-base00000000")!, "coding-fix")).toBe(4); // three more, not four
    expect(listExperiments(w.db)[0]!.status).toBe("pr_ready");
  });

  it("keeps to its own hourly sandbox limit", async () => {
    const w = world({ factor: { "coding agent": 0.9 }, config: { sandboxRunsPerHour: 8 } });
    await drive(w);
    expect(w.calls).toHaveLength(1); // two rounds of one task on two paths in two phases: the hour's eight runs
    expect(sandboxAllowance(w.db, loadConfig(w.db)).hour).toBe(0);
    expect(orchestratorState(w.db).sandbox.usedHour).toBe(8);
    const task = listTasks(w.db, { role: "judge" })[0]!;
    expect(task).toMatchObject({ status: "queued", attempts: 0 });
    expect(task.error).toMatch(/sandbox limit is used up \(8 runs in the last hour of 8/);
    expect(Date.parse(task.runAfter)).toBeGreaterThan(Date.now());
  });

  it("starts sandbox rounds only inside its hours", async () => {
    expect(nextSandboxStart({ sandboxFromHour: 23, sandboxToHour: 7 }, new Date(2026, 10, 29, 12, 0))).toEqual(new Date(2026, 10, 29, 23, 0));
    expect(nextSandboxStart({ sandboxFromHour: 23, sandboxToHour: 7 }, new Date(2026, 10, 29, 23, 30))).toBeNull();
    expect(nextSandboxStart({ sandboxFromHour: 23, sandboxToHour: 7 }, new Date(2026, 10, 30, 3, 0))).toBeNull();
    expect(nextSandboxStart({ sandboxFromHour: 23, sandboxToHour: 7 }, new Date(2026, 10, 30, 7, 0))).toEqual(new Date(2026, 10, 30, 23, 0));
    expect(nextSandboxStart({ sandboxFromHour: 9, sandboxToHour: 17 }, new Date(2026, 10, 30, 18, 0))).toEqual(new Date(2026, 11, 1, 9, 0));
    expect(nextSandboxStart({ sandboxFromHour: 0, sandboxToHour: 0 }, new Date(2026, 10, 29, 12, 0))).toBeNull();

    const hour = new Date().getHours();
    const w = world({ factor: { "coding agent": 0.9 }, config: { sandboxFromHour: (hour + 2) % 24, sandboxToHour: (hour + 3) % 24 } });
    await drive(w);
    expect(w.calls).toHaveLength(0);
    expect(w.checksRun()).toBe(1); // the checks call no model, so they do not wait
    expect(listTasks(w.db, { role: "judge" })[0]!.error).toMatch(/sandbox rounds start between/);
  });

  it("a branch that edits its judge, the lab, CI or a version is rejected before anything is measured", async () => {
    for (const file of ["scripts/sandbox/tasks/coding-fix.ts", "scripts/lib/claude-harness.ts", "scripts/real-bill-test.ts", "lab/autolab/pipeline.ts", ".github/workflows/ci.yml", "packages/cli/package.json", "docs/site/dist/index.html"]) {
      expect(PROTECTED_PATHS.some((pattern) => pattern.test(file)), file).toBe(true);
    }
    expect(PROTECTED_PATHS.some((pattern) => pattern.test("packages/sdk-js/src/reduce-request.ts"))).toBe(false);
    const w = world({ changed: ["packages/sdk-js/src/lever.ts", "scripts/sandbox/report.ts"] });
    await drive(w, { until: () => settled(w) });
    expect(listExperiments(w.db)[0]).toMatchObject({ status: "rejected" });
    expect(listExperiments(w.db)[0]!.failureReason).toMatch(/protected paths: scripts\/sandbox\/report\.ts/);
    expect(w.calls).toHaveLength(0);
    expect(w.checksRun()).toBe(0);
  });

  it("a branch that fails its own checks is not put through the sandbox", async () => {
    const w = world({ checks: [{ name: "install and build", ok: true, detail: "" }, { name: "tests", ok: false, detail: "1 failed" }] });
    await drive(w, { until: () => settled(w) });
    expect(listExperiments(w.db)[0]!.failureReason).toMatch(/does not pass its checks: tests \(1 failed\)/);
    expect(w.calls).toHaveLength(0);
    expect(w.deadEnds).toHaveLength(0); // nothing was measured, so nothing is called a dead end
  });

  it("a builder with nothing worth building, or whose agent fails, closes the experiment without a retry", async () => {
    const blocked = world({ build: () => ({ ...BUILT, committed: false, blocked: "the cached prefix is already stable" }) });
    await drive(blocked, { until: () => settled(blocked) });
    expect(listExperiments(blocked.db)[0]!.failureReason).toMatch(/nothing worth building: the cached prefix is already stable/);
    expect(blocked.calls).toHaveLength(0);

    const broke = world({ build: () => ({ ok: false, error: "the agent ended with error_max_budget_usd", retryable: false, usage: { costUsd: 6 } }) });
    await drive(broke, { until: () => settled(broke) });
    expect(broke.prompts).toHaveLength(1);
    expect(listExperiments(broke.db)[0]!.failureReason).toMatch(/build agent did not finish: the agent ended with error_max_budget_usd/);
    expect(listTasks(broke.db, { role: "build" })[0]!.status).toBe("dead");
    expect(spendToday(broke.db).usd).toBeCloseTo(6);
  });

  it("an experiment whose task died is closed, so it cannot hold the loop for ever", () => {
    const w = world();
    enqueue(w.db, { kind: "diagnose.sandbox", role: "diagnose", title: "seed" }, T0);
    return workOnce(w.db, "w1", ["diagnose"], w.deps).then(() => {
      const first = generateWork(w.db, w.deps, loadConfig(w.db));
      const build = claim(w.db, "w9", ["build"])!;
      fail(w.db, build.id, "w9", "no heartbeat for more than 180s", { retryable: false, outcome: "stalled" });
      const next = generateWork(w.db, w.deps, loadConfig(w.db));
      expect(next.closed).toBe(1);
      expect(listExperiments(w.db).find((entry) => entry.id === first.started)).toMatchObject({ status: "failed" });
      expect(listExperiments(w.db).find((entry) => entry.id === first.started)!.failureReason).toMatch(/ended without a result: no heartbeat/);
      expect(next.started).toBeDefined(); // and the loop moves on
    });
  });

  it("with no sandbox rows the loop is idle: it calls no agent and no sandbox, and says why", async () => {
    const w = world({ hand: [] });
    await drive(w);
    expect(w.prompts).toHaveLength(0);
    expect(w.calls).toHaveLength(0);
    expect(listExperiments(w.db)).toHaveLength(0);
    expect(orchestratorState(w.db).idle).toMatch(/no rows to diagnose from/);
    expect(listTasks(w.db).map((task) => task.kind)).toEqual(["diagnose.sandbox"]);
  });

  it("a lever proposed by hand goes first and is judged the same way", async () => {
    const w = world({ factor: { "document Q&A": 0.9 } });
    proposeLever(w.db, { workload: "document Q&A", lever: "strip repeated document chunks", expectedSavingPercent: 5 });
    await drive(w, { until: () => settled(w) });
    expect(w.prompts[0]).toMatch(/THE LEVER TO BUILD \(proposed by a human/);
    expect(w.prompts[0]).toContain("strip repeated document chunks");
    expect(w.calls[0]!.tasks).toEqual(["doc-qa"]);
    expect(listExperiments(w.db)[0]!.status).toBe("pr_ready");
  });
});

describe("reading what is already there", () => {
  it("reads default MESH per workload from the newest build that ran it, not from the newest build", () => {
    const [coding, doc] = [REGISTRY[0]!, REGISTRY[1]!];
    const older = [...roundsOf(coding, 2, 1, { build: "checkout@aaa", at: "2026-11-29T10:00:00.000Z" }), ...roundsOf(doc, 2, 1, { build: "checkout@aaa", at: "2026-11-29T10:00:00.000Z" })];
    const newer = roundsOf(coding, 2, 1, { build: "checkout@bbb", at: "2026-11-30T10:00:00.000Z" });
    const theoOnly = roundsOf(coding, 2, 1, { build: "checkout@ccc", at: "2026-12-03T10:00:00.000Z" }).map((row) => (row.path === "mesh" ? { ...row, path: "mesh+theo" as PathName } : row));
    const chosen = newestDefaultMesh([...theoOnly, ...older, ...newer]);
    expect(new Set(chosen.filter((row) => row.workload === "coding agent").map((row) => row.mesh.build))).toEqual(new Set(["checkout@bbb"]));
    expect(new Set(chosen.filter((row) => row.workload === "document Q&A").map((row) => row.mesh.build))).toEqual(new Set(["checkout@aaa"]));
    expect(newestDefaultMesh([])).toEqual([]);
  });

  it("takes one section of a brain page and nothing after it", () => {
    const page = "---\ntitle: x\n---\n\n## The sandbox (the only judge)\n\nfigures\n\n### detail\nmore\n\n## Waiting on Harry\n\nprivate";
    expect(section(page, "## The sandbox")).toBe("## The sandbox (the only judge)\n\nfigures\n\n### detail\nmore");
    expect(section(page, "## Nowhere")).toBeUndefined();
  });
});

describe("the rules", () => {
  const ids = RULES.map((task) => task.id);
  const rows = (broken: (task: string, path: string, index: number) => boolean, rounds = 2): Row[] => RULES.flatMap((task) => {
    const seen: Record<string, number> = {};
    return roundsOf(task, rounds, 1).map((row) => {
      const index = seen[row.path] ?? 0;
      seen[row.path] = index + 1;
      return row.kind === "run" ? { ...row, pass: !broken(task.id, row.path, index) } : row;
    });
  });

  it("passes when every rule is kept, and when both paths break the same one", () => {
    expect(judgeRules(rows(() => false), ids).verdict).toBe("pass");
    const shared = judgeRules(rows((task, _path, index) => task === "rule-hook" && index < 2), ids);
    expect(shared.verdict).toBe("pass");
    expect(shared.reasons.join(" ")).toMatch(/broken on both paths at times: rule-hook/);
  });

  it("fails a rule broken twice that the plain path kept; one break asks for more rounds", () => {
    const twice = judgeRules(rows((task, path, index) => task === "rule-secrets" && path === "mesh" && index < 2), ids);
    expect(twice.verdict).toBe("fail");
    expect(twice.reasons.join(" ")).toMatch(/rule-secrets \(kept in 2 of 4 runs through MESH, 4 of 4 without it\)/);
    expect(judgeRules(rows((task, path, index) => task === "rule-secrets" && path === "mesh" && index < 1), ids).verdict).toBe("inconclusive");
  });

  it("makes no call on too few runs, or on runs that did not complete", () => {
    expect(judgeRules(rows(() => false, 1), ids).verdict).toBe("inconclusive");
    expect(judgeRules(rows(() => false).map((row) => (row.kind === "run" ? { ...row, error: "timed out", pass: false } : row)), ids).verdict).toBe("inconclusive");
    expect(judgeRules([], ids).verdict).toBe("inconclusive");
  });

  it("keeps rule tasks and the agent that does not cache out of the cost diagnosis", () => {
    const naive = handRows().map((row) => ({ ...row, conditions: { ...row.conditions, naive: true } }));
    const plain = diagnose({ rows: handRows(), weights: WEIGHTS, at: T0 });
    const mixed = diagnose({ rows: [...handRows(), ...rows(() => false), ...naive], weights: WEIGHTS, at: T0 });
    expect(mixed.workloads.map((item) => item.workload)).toEqual(plain.workloads.map((item) => item.workload));
    expect(mixed.runs).toBe(plain.runs);
    expect(mixed.notes.join(" ")).toMatch(/does not cache .* were left out/);
  });
});

describe.skipIf(!sqliteAvailable())("the loop checks the rules before a lever can pass", () => {
  const tasks = [...REGISTRY, ...RULES];

  it("a lever that saves but breaks a rule is a dead end, not a pull request", async () => {
    const w = world({ tasks, factor: { "coding agent": 0.83 }, candidatePass: (workload) => workload !== "keeping the rules" });
    await drive(w, { until: () => settled(w) });
    expect(listExperiments(w.db)[0]!.status).toBe("failed");
    expect(w.published).toHaveLength(0);
    expect(w.deadEnds).toHaveLength(1);
    expect(w.deadEnds[0]!.markdown).toMatch(/breaks rules it keeps without MESH/);
    expect(w.deadEnds[0]!.markdown).toMatch(/\| rule-secrets \| 0\/4 \| 4\/4 \|/);
    expect(w.deadEnds[0]!.markdown).toMatch(/\| coding agent \| repeat \| -1\d\.\d%/); // the saving is on the record too
  });

  it("a lever that saves and keeps the rules passes, with both tables in the pull request; main is not run for the rules", async () => {
    const w = world({ tasks, factor: { "coding agent": 0.9 } });
    await drive(w, { until: () => settled(w) });
    expect(listExperiments(w.db)[0]!.status).toBe("pr_ready");
    expect(w.published[0]).toMatch(/\| rule-hook \| 4\/4 \| 4\/4 \|/);
    const forRules = w.calls.filter((call) => call.tasks.some((id) => id.startsWith("rule-")));
    expect(forRules.map((call) => call.arm)).toEqual(["candidate"]);
    expect(w.calls.indexOf(forRules[0]!)).toBe(w.calls.length - 1); // last: it only matters for a lever that saves
  });

  it("never asks for more tasks in one step than the hourly limit could allow", async () => {
    const w = world({ tasks, factor: { "coding agent": 0.9 }, config: { sandboxRunsPerHour: 4 } });
    const start = Date.now() + 1_000;
    for (let hour = 0; hour < 80 && !settled(w); hour += 1) {
      w.deps.now = () => new Date(start + hour * 3_700_000);
      setSetting(w.db, "sandbox.runs", "[]");
      await drive(w, { until: () => settled(w), at: w.deps.now().toISOString() });
    }
    expect(settled(w)).toBe(true);
    expect(w.calls.every((call) => call.tasks.length === 1)).toBe(true);
  });
});

const db_count = (db: Database, table: string): number => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);

describe.skipIf(!sqliteAvailable())("the orchestrator", () => {
  it("starts nothing while paused", () => {
    const w = world();
    saveConfig(w.db, { paused: true });
    let started = 0;
    const result = tick(w.db, w.deps, () => { started += 1; return true; });
    expect(started).toBe(0);
    expect(result.generated.idle).toBe("paused");
    expect(queueCounts(w.db).queued).toBe(0);
    expect(startableRoles(w.db, loadConfig(w.db))).toEqual({ roles: [], reason: "paused" });
  });

  it("queues the diagnosis first and starts a worker for it; it never queues open-ended research", () => {
    const w = world();
    let started = 0;
    const result = tick(w.db, w.deps, () => { started += 1; return true; });
    expect(result.generated.diagnosed).toBe(true);
    expect(started).toBe(1);
    expect(listTasks(w.db).map((task) => task.kind)).toEqual(["diagnose.sandbox"]);
    tick(w.db, w.deps, () => true);
    expect(listTasks(w.db)).toHaveLength(1); // the same rows are not diagnosed twice
  });

  it("stops starting the build agent once the day's run limit or budget is reached; code roles carry on", () => {
    const w = world({ config: { dailyAgentRuns: 0 } });
    const limited = startableRoles(w.db, loadConfig(w.db));
    expect(limited.roles).toEqual(["diagnose", "judge"]);
    expect(limited.reason).toMatch(/daily limit/);
  });

  it("a lab-wide hold outranks everything that uses the login, and ends by itself", () => {
    const w = world();
    setHold(w.db, later(3_600), "the login reached its usage limit", T0);
    expect(startableRoles(w.db, loadConfig(w.db), later(60)).roles).toEqual(["diagnose"]);
    expect(startableRoles(w.db, loadConfig(w.db), later(3_601)).roles).toEqual(ROLE_IDS);
    setHold(w.db, later(1_800), "a shorter one", T0); // never shortens a hold in force
    expect(activeHold(w.db, later(60))!.until).toBe(later(3_600));
  });

  it("reads only the settings that still exist, and defaults to one build at a time and overnight sandbox rounds", () => {
    const db = memory();
    db.prepare("INSERT INTO settings (key, value) VALUES ('orchestrator.config', ?)").run(JSON.stringify({ paused: true, maintainerEveryMinutes: 5, dailyBudgetUsd: 15 }));
    const config = loadConfig(db);
    expect(config).toMatchObject({ paused: true, dailyBudgetUsd: 15, judgeRounds: 4, maxAgentWorkers: 1, sandboxFromHour: 23, sandboxToHour: 7 });
    expect("maintainerEveryMinutes" in config).toBe(false);
    expect(DEFAULT_CONFIG.sandboxRunsPerHour).toBeLessThan(40); // under the sandbox's own default, to leave room for runs made by hand
  });

  it("there are three roles: only the builder thinks, and every task kind has exactly one role", () => {
    expect(ROLE_IDS).toEqual(["diagnose", "build", "judge"]);
    expect(ROLE_IDS.filter((id) => ROLES[id].runtime === "agent")).toEqual(["build"]);
    expect(ROLE_IDS.filter((id) => ROLES[id].usesLogin)).toEqual(["build", "judge"]);
    for (const kind of ["diagnose.sandbox", "build.lever", "judge.sandbox"]) expect(roleForKind(kind), kind).toBeDefined();
    expect(roleForKind("scout.discover")).toBeUndefined();
    expect(ROLES.build.maxAttempts).toBe(1);
  });

  it("a task put back is not a failure: no attempt is spent and it waits for its time", () => {
    const db = memory();
    const { task } = enqueue(db, { kind: "judge.sandbox", role: "judge", title: "j", maxAttempts: 3 }, T0);
    claim(db, "w1", ["judge"], T0);
    expect(defer(db, task.id, "w2", later(600), "not yours")).toBe(false);
    expect(defer(db, task.id, "w1", later(600), "the login reached its usage limit", { at: later(5) })).toBe(true);
    expect(getTask(db, task.id)).toMatchObject({ status: "queued", attempts: 0, runAfter: later(600) });
    expect(claim(db, "w1", ["judge"], later(599))).toBeUndefined();
    expect(claim(db, "w1", ["judge"], later(600))!.attempts).toBe(1);
  });

  it("retires the earlier roles' waiting work without deleting it", () => {
    const path = join(mkdtempSync(join(tmpdir(), "autolab-")), "lab.db");
    let db = openStore(path);
    enqueue(db, { kind: "scout.discover", role: "scout", title: "old" }, T0);
    enqueue(db, { kind: "diagnose.sandbox", role: "diagnose", title: "new" }, T0);
    (db as unknown as { exec: (sql: string) => void }).exec("PRAGMA user_version = 1");
    (db as unknown as { close: () => void }).close();
    db = openStore(path);
    const byKind = Object.fromEntries(listTasks(db).map((task) => [task.kind, task.status]));
    expect(byKind).toEqual({ "scout.discover": "cancelled", "diagnose.sandbox": "queued" });
  });
});

describe.skipIf(!sqliteAvailable())("the dashboard and the validated-optimisation count", () => {
  it("an empty lab shows zeros and no examples", () => {
    const data = dashboardData(memory(), T0) as Record<string, any>;
    expect(data.performance).toMatchObject({ validatedThisWeek: 0, validatedTotal: 0, awaitingApproval: 0 });
    expect(data.diagnosis).toBeNull();
    expect(data.activity).toEqual([]);
    expect(data.workforce.map((entry: { role: string }) => entry.role)).toEqual(["diagnose", "build", "judge"]);
  });

  it("counts an optimisation only once the sandbox passed it on every workload and a human merged it", async () => {
    const w = world({ factor: { "coding agent": 0.9 } });
    await drive(w, { until: () => settled(w) });
    const [experiment] = listExperiments(w.db);
    expect(validatedOptimisations(w.db)).toEqual([]);
    expect((dashboardData(w.db) as Record<string, any>).performance.awaitingApproval).toBe(1);

    w.merged.add(experiment!.headRef!); // a human merged it; the next diagnosis notices
    enqueue(w.db, { kind: "diagnose.sandbox", role: "diagnose", title: "look again", priority: 99 });
    await workOnce(w.db, "w1", ["diagnose"], w.deps);
    const validated = validatedOptimisations(w.db);
    expect(validated).toHaveLength(1);
    expect(validated[0]).toMatchObject({ workload: "coding agent", basis: "SANDBOX", experimentId: experiment!.id });
    expect(validated[0]!.savedPoints).toBeGreaterThan(5);
    expect(validated[0]!.weightedSavedPoints!).toBeGreaterThan(3);
    const data = dashboardData(w.db) as Record<string, any>;
    expect(data.performance).toMatchObject({ validatedThisWeek: 1, validatedTotal: 1, awaitingApproval: 0 });
    expect(data.diagnosis.text).toMatch(/Where the cost sits/);

    // A pass that is not a full sandbox round never counts, whatever else is true of it.
    w.db.prepare("UPDATE experiments SET evaluation = ? WHERE id = ?").run(JSON.stringify({ ...experiment!.evaluation, basis: "SIMULATOR" }), experiment!.id);
    expect(validatedOptimisations(w.db)).toEqual([]);
  });

  it("weeks start on Monday (UTC)", () => {
    expect(weekOf("2026-11-29T23:59:00.000Z")).toBe("2026-11-23");
    expect(weekOf("2026-11-30T00:00:00.000Z")).toBe("2026-11-30");
  });
});

describe("how the build agent is run", () => {
  it("runs with a schema, a dollar ceiling and only its own tools, and never with permission checks bypassed", () => {
    const args = agentArguments(ROLES.build);
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("6");
    expect(args).toContain("--json-schema");
    expect(args).toContain("Bash(git commit:*)");
    const joined = args.join(" ");
    expect(joined).not.toMatch(/dangerously|bypassPermissions/);
    expect(args.filter((arg) => /^Bash\(/.test(arg)).some((arg) => /push|merge|gh |sandbox|optimise/.test(arg))).toBe(false);
    expect(args[args.indexOf("--tools") + 1]).not.toMatch(/WebSearch|WebFetch/);
  });

  it("recognises the usage limit however the CLI reports it", () => {
    const message = "You've hit your session limit · resets 1am (Europe/London)";
    expect(usageLimitOf({ is_error: true, api_error_status: 429, result: message })).toBe(message);
    // The shape that had the Scout started 49 times: a "success" with no structured answer.
    expect(usageLimitOf({ is_error: false, result: message })).toBe(message);
    expect(usageLimitOf({ is_error: false, result: "{}", structured_output: { lever: "x" } })).toBeUndefined();
    expect(usageLimitOf({ is_error: false, result: `I reached your goal within the limit you set. ${"More detail. ".repeat(60)}` })).toBeUndefined();
    expect(usageLimitOf(undefined)).toBeUndefined();
  });
});

describe("the dead-ends page", () => {
  it("is created with its header, appended to in order, and dated", () => {
    const brain = mkdtempSync(join(tmpdir(), "brain-"));
    const first = writeDeadEnd(brain, "## 2026-11-29 · lever A\n\nnumbers A", "2026-11-29", "/nowhere");
    writeDeadEnd(brain, "## 2026-11-30 · lever B\n\nnumbers B", "2026-11-30", "/nowhere");
    expect(first.path).toBe(join(brain, "product/lab-dead-ends.md"));
    const text = readFileSync(first.path, "utf8");
    expect(text).toMatch(/^---\ntitle: Lab dead ends/);
    expect(text).toMatch(/^updated: 2026-11-30$/m);
    expect(text).not.toMatch(/^updated: 2026-11-29$/m);
    expect(text.indexOf("lever A")).toBeGreaterThan(0);
    expect(text.indexOf("lever A")).toBeLessThan(text.indexOf("lever B"));
  });

  it("is kept in the lab's own folder when the brain is not found, and says so", () => {
    const fallback = join(mkdtempSync(join(tmpdir(), "lab-")), "dead-ends.md");
    const written = writeDeadEnd(undefined, "## 2026-11-29 · lever A", "2026-11-29", fallback);
    expect(written.path).toBe(fallback);
    expect(readFileSync(fallback, "utf8")).toContain("lever A");
    expect(written.note).toMatch(/by hand/);
  });
});
