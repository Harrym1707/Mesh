/**
 * The central orchestrator.
 *
 * A loop with no memory of its own. Every tick it reads the store and does
 * what the store says is needed: put back tasks whose worker went quiet, make
 * sure the next step exists (a diagnosis when the sandbox's rows changed, one
 * experiment when none is open), and start workers for the tasks that are
 * ready, within the limits on concurrency, on the day's spend and on the
 * login: after a usage limit nothing that uses the login starts until the
 * limit lifts. Kill it at any point and start it again: it carries on from
 * the same rows.
 *
 * Workers are separate, finite processes (`worker.ts`): one claims one task,
 * runs it, writes the result and exits. If the orchestrator dies the workers
 * finish and record their results anyway; if a worker dies the orchestrator
 * notices its silence and re-queues the task.
 */

import { claim, complete, defer, fail, heartbeat, queueCounts, reapStalled, spendToday, type Task } from "./queue.js";
import { DEFAULT_LOOP_SETTINGS, activeHold, generateWork, runTask, sandboxAllowance, type Hold, type LoopSettings, type PipelineDeps } from "./pipeline.js";
import { ROLES, ROLE_IDS, type RoleId } from "./roles.js";
import { getSetting, logActivity, nowIso, setSetting, type Database } from "./store.js";

export type OrchestratorConfig = LoopSettings & {
  /** Most worker processes at once. */
  maxWorkers: number;
  /** Most agent (model-backed) workers at once. */
  maxAgentWorkers: number;
  /** The lab stops starting agent jobs once the day's recorded spend reaches this. */
  dailyBudgetUsd: number;
  /** The most agent jobs started in one UTC day, whatever they cost. */
  dailyAgentRuns: number;
  /** Seconds without a heartbeat before a running task is taken back. */
  stallSeconds: number;
  /** When true the orchestrator starts no new work (running tasks finish). */
  paused: boolean;
};

export const DEFAULT_CONFIG: OrchestratorConfig = {
  ...DEFAULT_LOOP_SETTINGS,
  maxWorkers: 2,
  maxAgentWorkers: 1,
  dailyBudgetUsd: 10,
  // One experiment at a time needs one build a time; four a day is the most the loop may start.
  dailyAgentRuns: 4,
  stallSeconds: 180,
  paused: false,
};

/** The configuration in force: defaults overridden by what the store holds. */
export function loadConfig(db: Database): OrchestratorConfig {
  const stored = getSetting(db, "orchestrator.config");
  let overrides: Partial<OrchestratorConfig> = {};
  try { overrides = stored === undefined ? {} : JSON.parse(stored) as Partial<OrchestratorConfig>; } catch { overrides = {}; }
  // Only settings that still exist are read: a store written by an earlier version may hold others.
  const known = Object.fromEntries(Object.entries(overrides).filter(([key]) => key in DEFAULT_CONFIG));
  return { ...DEFAULT_CONFIG, ...known };
}

export function saveConfig(db: Database, update: Partial<OrchestratorConfig>): OrchestratorConfig {
  const next = { ...loadConfig(db), ...update };
  setSetting(db, "orchestrator.config", JSON.stringify(next));
  logActivity(db, { actor: "human", kind: "config.changed", message: `Orchestrator configuration: ${JSON.stringify(update)}` });
  return next;
}

/** Roles whose next task may start now, given what is running and what has been spent. */
export function startableRoles(db: Database, config: OrchestratorConfig, at: string = nowIso()): { roles: RoleId[]; reason?: string } {
  if (config.paused) return { roles: [], reason: "paused" };
  const running = db.prepare("SELECT role FROM tasks WHERE status = 'running'").all().map((row) => row.role as RoleId);
  if (running.length >= config.maxWorkers) return { roles: [], reason: "all worker slots are busy" };
  const agentsRunning = running.filter((role) => ROLES[role]?.runtime === "agent").length;
  const spent = spendToday(db, at);
  const agentRunsToday = Number(db.prepare(
    `SELECT COUNT(*) AS n FROM task_runs r JOIN tasks t ON t.id = r.task_id
     WHERE r.started_at >= ? AND t.role IN (${ROLE_IDS.filter((id) => ROLES[id].runtime === "agent").map(() => "?").join(", ")})`,
  ).get(`${at.slice(0, 10)}T00:00:00.000Z`, ...ROLE_IDS.filter((id) => ROLES[id].runtime === "agent"))!.n);
  let reason: string | undefined;
  // After a usage limit, nothing that spends the login starts until it lifts: no retry, no new work.
  const hold = activeHold(db, at);
  if (hold !== undefined) {
    return { roles: ROLE_IDS.filter((id) => !ROLES[id].usesLogin), reason: `holding until ${hold.until}: ${hold.reason}` };
  }
  let agentsAllowed = agentsRunning < config.maxAgentWorkers;
  if (agentsAllowed && spent.usd >= config.dailyBudgetUsd) {
    agentsAllowed = false;
    reason = `today's spend $${spent.usd.toFixed(2)} has reached the $${config.dailyBudgetUsd.toFixed(2)} daily budget`;
  }
  if (agentsAllowed && agentRunsToday >= config.dailyAgentRuns) {
    agentsAllowed = false;
    reason = `${agentRunsToday} agent jobs have started today, the daily limit`;
  }
  const roles = ROLE_IDS.filter((id) => ROLES[id].runtime === "code" || agentsAllowed);
  return { roles, ...(reason ? { reason } : {}) };
}

export type TickResult = { reaped: number; generated: { diagnosed: boolean; started?: string; idle?: string; closed: number }; started: number; heldBack?: string };

/**
 * One pass of the orchestrator. `startWorker` launches a worker that will
 * claim a task for one of the given roles; it returns false if it could not.
 */
export function tick(
  db: Database,
  deps: Pick<PipelineDeps, "baselineRef" | "createWorktree" | "sandboxStamp">,
  startWorker: (roles: RoleId[]) => boolean,
  at: string = nowIso(),
): TickResult {
  const config = loadConfig(db);
  const reaped = reapStalled(db, config.stallSeconds, at).length;
  const generated = config.paused ? { diagnosed: false, closed: 0, idle: "paused" } : generateWork(db, deps, config, at);

  let started = 0;
  let heldBack: string | undefined;
  for (;;) {
    const { roles, reason } = startableRoles(db, config, at);
    if (reason !== undefined) heldBack = reason;
    if (roles.length === 0) break;
    const marks = roles.map(() => "?").join(", ");
    const ready = Number(db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE status = 'queued' AND run_after <= ? AND role IN (${marks})`).get(at, ...roles)!.n);
    const running = Number(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'running'").get()!.n);
    // A worker started in this pass has not claimed its task yet, so that task still counts as queued.
    if (ready <= started || running + started >= config.maxWorkers) break;
    if (!startWorker(roles)) break;
    started += 1;
    if (started >= config.maxWorkers) break;
  }
  if (heldBack !== undefined && getSetting(db, "orchestrator.heldBack") !== heldBack) {
    setSetting(db, "orchestrator.heldBack", heldBack);
    logActivity(db, { at, actor: "orchestrator", kind: "orchestrator.held", message: `Not starting agent work: ${heldBack}.` });
  } else if (heldBack === undefined && getSetting(db, "orchestrator.heldBack") !== "") {
    setSetting(db, "orchestrator.heldBack", "");
  }
  setSetting(db, "orchestrator.heartbeat", at);
  return { reaped, generated, started, ...(heldBack ? { heldBack } : {}) };
}

/**
 * What a worker process does: claim one task for its roles, run it with a
 * heartbeat, record the outcome. Returns the task it ran, or undefined when
 * there was nothing to claim.
 */
export async function workOnce(db: Database, workerId: string, roles: readonly RoleId[], deps: PipelineDeps, at?: string): Promise<Task | undefined> {
  const task = claim(db, workerId, roles, at);
  if (task === undefined) return undefined;
  const beat = (): void => { heartbeat(db, task.id, workerId); };
  const timer = setInterval(beat, 20_000);
  timer.unref?.();
  try {
    const outcome = await runTask(db, task, deps, beat, loadConfig(db));
    if (outcome.ok) complete(db, task.id, workerId, outcome.result, outcome.usage);
    else if (outcome.deferUntil !== undefined) defer(db, task.id, workerId, outcome.deferUntil, outcome.error, { usage: outcome.usage });
    else fail(db, task.id, workerId, outcome.error, { retryable: outcome.retryable, usage: outcome.usage });
  } catch (error) {
    fail(db, task.id, workerId, error instanceof Error ? error.message : String(error), { outcome: "crashed" });
  } finally {
    clearInterval(timer);
  }
  return task;
}

/** A snapshot for `status` and the dashboard. */
export function orchestratorState(db: Database, at: string = nowIso()): {
  alive: boolean; lastTick?: string; config: OrchestratorConfig; queue: ReturnType<typeof queueCounts>; spend: { usd: number; runs: number }; heldBack?: string;
  hold?: Hold; idle?: string; sandbox: { usedHour: number; usedDay: number };
} {
  const lastTick = getSetting(db, "orchestrator.heartbeat");
  const heldBack = getSetting(db, "orchestrator.heldBack");
  return {
    alive: lastTick !== undefined && Date.parse(at) - Date.parse(lastTick) < 120_000,
    ...(lastTick ? { lastTick } : {}),
    config: loadConfig(db),
    queue: queueCounts(db),
    spend: spendToday(db, at),
    ...(heldBack ? { heldBack } : {}),
    ...(activeHold(db, at) ? { hold: activeHold(db, at)! } : {}),
    ...(getSetting(db, "loop.idle") ? { idle: getSetting(db, "loop.idle")! } : {}),
    sandbox: (({ usedHour, usedDay }) => ({ usedHour, usedDay }))(sandboxAllowance(db, loadConfig(db), at)),
  };
}
