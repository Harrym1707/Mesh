/**
 * The durable task queue.
 *
 * Agents do not talk to each other. One agent's output becomes rows in the
 * store and, where there is more to do, new tasks here. A task is a finite
 * job: it is claimed by exactly one worker, it heartbeats while it runs, and
 * it ends succeeded, or failed and re-queued with a backoff, or dead after
 * its last attempt. A worker that vanishes is noticed by its silence and the
 * task goes back in the queue. Nothing here depends on a process staying up.
 */

import { json, logActivity, newId, nowIso, parse, transaction, type Database } from "./store.js";

export type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "dead" | "cancelled";

export type Task = {
  id: string;
  kind: string;
  role: string;
  title: string;
  payload: Record<string, unknown>;
  status: TaskStatus;
  priority: number;
  dedupeKey?: string;
  dependsOn: string[];
  attempts: number;
  maxAttempts: number;
  runAfter: string;
  timeoutSeconds: number;
  budgetUsd: number;
  claimedBy?: string;
  heartbeatAt?: string;
  parentTask?: string;
  result?: unknown;
  error?: string;
  createdAt: string;
  updatedAt: string;
};

function toTask(row: Record<string, unknown>): Task {
  return {
    id: row.id as string,
    kind: row.kind as string,
    role: row.role as string,
    title: row.title as string,
    payload: parse<Record<string, unknown>>(row.payload, {}),
    status: row.status as TaskStatus,
    priority: Number(row.priority),
    ...(row.dedupe_key ? { dedupeKey: row.dedupe_key as string } : {}),
    dependsOn: parse<string[]>(row.depends_on, []),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    runAfter: row.run_after as string,
    timeoutSeconds: Number(row.timeout_s),
    budgetUsd: Number(row.budget_usd),
    ...(row.claimed_by ? { claimedBy: row.claimed_by as string } : {}),
    ...(row.heartbeat_at ? { heartbeatAt: row.heartbeat_at as string } : {}),
    ...(row.parent_task ? { parentTask: row.parent_task as string } : {}),
    ...(row.result ? { result: parse<unknown>(row.result, undefined) } : {}),
    ...(row.error ? { error: row.error as string } : {}),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

export type NewTask = {
  kind: string;
  role: string;
  title: string;
  payload?: Record<string, unknown>;
  priority?: number;
  /** At most one queued-or-running task may hold a key: a second enqueue returns the first. */
  dedupeKey?: string;
  dependsOn?: string[];
  maxAttempts?: number;
  runAfter?: string;
  timeoutSeconds?: number;
  budgetUsd?: number;
  parentTask?: string;
  actor?: string;
};

/** Add a task. Returns the existing live task instead when the dedupe key is already taken. */
export function enqueue(db: Database, task: NewTask, at: string = nowIso()): { task: Task; created: boolean } {
  return transaction(db, () => {
    if (task.dedupeKey !== undefined) {
      const live = db.prepare("SELECT * FROM tasks WHERE dedupe_key = ? AND status IN ('queued', 'running')").get(task.dedupeKey);
      if (live !== undefined) return { task: toTask(live), created: false };
    }
    const id = newId("task");
    db.prepare(`INSERT INTO tasks (id, kind, role, title, payload, priority, dedupe_key, depends_on, max_attempts,
        run_after, timeout_s, budget_usd, parent_task, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, task.kind, task.role, task.title, json(task.payload ?? {}), task.priority ?? 50, task.dedupeKey ?? null,
      json(task.dependsOn ?? []), task.maxAttempts ?? 3, task.runAfter ?? at, task.timeoutSeconds ?? 900,
      task.budgetUsd ?? 0, task.parentTask ?? null, at, at,
    );
    logActivity(db, { at, actor: task.actor ?? "orchestrator", kind: "task.queued", subject: `task:${id}`, message: `${task.kind}: ${task.title}` });
    return { task: toTask(db.prepare("SELECT * FROM tasks WHERE id = ?").get(id)!), created: true };
  });
}

export function getTask(db: Database, id: string): Task | undefined {
  const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  return row === undefined ? undefined : toTask(row);
}

export function listTasks(db: Database, filter: { status?: TaskStatus; role?: string; limit?: number } = {}): Task[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) { where.push("status = ?"); params.push(filter.status); }
  if (filter.role) { where.push("role = ?"); params.push(filter.role); }
  const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
  return db.prepare(sql).all(...params, filter.limit ?? 200).map(toTask);
}

/**
 * Claim the best runnable task for one of `roles`: queued, due, and with every
 * dependency succeeded. One write transaction, so two workers can never take
 * the same task. A task whose dependency is dead or cancelled can never run
 * and is cancelled here, with the reason.
 */
export function claim(db: Database, workerId: string, roles: readonly string[], at: string = nowIso()): Task | undefined {
  if (roles.length === 0) return undefined;
  return transaction(db, () => {
    const marks = roles.map(() => "?").join(", ");
    const candidates = db.prepare(
      `SELECT * FROM tasks WHERE status = 'queued' AND run_after <= ? AND role IN (${marks})
       ORDER BY priority DESC, created_at ASC LIMIT 50`,
    ).all(at, ...roles).map(toTask);
    for (const candidate of candidates) {
      let ready = true;
      let blockedBy: string | undefined;
      for (const dependency of candidate.dependsOn) {
        const status = db.prepare("SELECT status FROM tasks WHERE id = ?").get(dependency)?.status as TaskStatus | undefined;
        if (status === "succeeded") continue;
        ready = false;
        if (status === undefined || status === "dead" || status === "cancelled") blockedBy = dependency;
        break;
      }
      if (blockedBy !== undefined) {
        db.prepare("UPDATE tasks SET status = 'cancelled', error = ?, updated_at = ? WHERE id = ?")
          .run(`dependency ${blockedBy} did not succeed`, at, candidate.id);
        logActivity(db, { at, actor: "orchestrator", kind: "task.cancelled", subject: `task:${candidate.id}`, message: `${candidate.kind} cancelled: dependency ${blockedBy} did not succeed` });
        continue;
      }
      if (!ready) continue;
      const attempt = candidate.attempts + 1;
      db.prepare("UPDATE tasks SET status = 'running', attempts = ?, claimed_by = ?, heartbeat_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'")
        .run(attempt, workerId, at, at, candidate.id);
      db.prepare("INSERT INTO task_runs (task_id, attempt, worker_id, pid, started_at) VALUES (?, ?, ?, ?, ?)")
        .run(candidate.id, attempt, workerId, process.pid, at);
      logActivity(db, { at, actor: candidate.role, kind: "task.started", subject: `task:${candidate.id}`, message: `${candidate.kind} (attempt ${attempt} of ${candidate.maxAttempts}): ${candidate.title}` });
      return toTask(db.prepare("SELECT * FROM tasks WHERE id = ?").get(candidate.id)!);
    }
    return undefined;
  });
}

/** A running worker says it is alive. Returns false if the task is no longer its own (it was reaped). */
export function heartbeat(db: Database, taskId: string, workerId: string, at: string = nowIso()): boolean {
  const changed = db.prepare("UPDATE tasks SET heartbeat_at = ?, updated_at = ? WHERE id = ? AND status = 'running' AND claimed_by = ?")
    .run(at, at, taskId, workerId).changes;
  return Number(changed) > 0;
}

export type RunUsage = { costUsd?: number; tokensIn?: number; tokensOut?: number; logPath?: string };

function closeRun(db: Database, taskId: string, outcome: string, at: string, usage: RunUsage, error?: string): void {
  db.prepare(`UPDATE task_runs SET finished_at = ?, outcome = ?, cost_usd = ?, tokens_in = ?, tokens_out = ?, log_path = ?, error = ?
    WHERE id = (SELECT MAX(id) FROM task_runs WHERE task_id = ? AND finished_at IS NULL)`)
    .run(at, outcome, usage.costUsd ?? 0, usage.tokensIn ?? 0, usage.tokensOut ?? 0, usage.logPath ?? null, error ?? null, taskId);
  if ((usage.costUsd ?? 0) > 0 || outcome !== "stalled") {
    const day = at.slice(0, 10);
    db.prepare("INSERT INTO spend (day, usd, runs) VALUES (?, ?, 1) ON CONFLICT(day) DO UPDATE SET usd = usd + excluded.usd, runs = runs + 1")
      .run(day, usage.costUsd ?? 0);
  }
}

/** The task succeeded. Only the worker that holds it may say so. */
export function complete(db: Database, taskId: string, workerId: string, result: unknown, usage: RunUsage = {}, at: string = nowIso()): boolean {
  return transaction(db, () => {
    const changed = db.prepare("UPDATE tasks SET status = 'succeeded', result = ?, error = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND claimed_by = ?")
      .run(json(result), at, taskId, workerId).changes;
    if (Number(changed) === 0) return false;
    closeRun(db, taskId, "succeeded", at, usage);
    const task = getTask(db, taskId)!;
    logActivity(db, { at, actor: task.role, kind: "task.succeeded", subject: `task:${taskId}`, message: `${task.kind}: ${task.title}` });
    return true;
  });
}

/** Backoff before attempt n+1: 1 min, 4 min, 16 min, capped at an hour. */
export function backoffSeconds(attempts: number): number {
  return Math.min(3_600, 60 * 4 ** Math.max(0, attempts - 1));
}

/**
 * The attempt failed. Re-queued with a backoff while attempts remain and the
 * failure is one a retry could fix; otherwise dead. Returns the new status.
 */
export function fail(
  db: Database,
  taskId: string,
  workerId: string,
  error: string,
  options: { retryable?: boolean; outcome?: string; usage?: RunUsage; at?: string } = {},
): TaskStatus | undefined {
  const at = options.at ?? nowIso();
  return transaction(db, () => {
    const task = getTask(db, taskId);
    if (task === undefined || task.status !== "running" || task.claimedBy !== workerId) return undefined;
    const retry = options.retryable !== false && task.attempts < task.maxAttempts;
    const status: TaskStatus = retry ? "queued" : "dead";
    const runAfter = retry ? new Date(Date.parse(at) + backoffSeconds(task.attempts) * 1000).toISOString() : task.runAfter;
    db.prepare("UPDATE tasks SET status = ?, error = ?, run_after = ?, claimed_by = NULL, heartbeat_at = NULL, updated_at = ? WHERE id = ?")
      .run(status, error.slice(0, 4_000), runAfter, at, taskId);
    closeRun(db, taskId, options.outcome ?? "failed", at, options.usage ?? {}, error.slice(0, 4_000));
    logActivity(db, {
      at, actor: task.role, kind: retry ? "task.retry" : "task.dead", subject: `task:${taskId}`,
      message: `${task.kind} ${options.outcome ?? "failed"} on attempt ${task.attempts} of ${task.maxAttempts}${retry ? `; retry after ${runAfter}` : "; no attempts left"}: ${error.slice(0, 300)}`,
    });
    return status;
  });
}

/**
 * Put a running task back in the queue to run no earlier than `runAfter`,
 * without spending one of its attempts. For work that cannot go on yet through
 * no fault of its own: the login is at its usage limit, the hour's sandbox
 * runs are used up, or a long job has more steps to do.
 */
export function defer(
  db: Database,
  taskId: string,
  workerId: string,
  runAfter: string,
  reason: string,
  options: { usage?: RunUsage; at?: string } = {},
): boolean {
  const at = options.at ?? nowIso();
  return transaction(db, () => {
    const task = getTask(db, taskId);
    if (task === undefined || task.status !== "running" || task.claimedBy !== workerId) return false;
    db.prepare("UPDATE tasks SET status = 'queued', attempts = ?, error = ?, run_after = ?, claimed_by = NULL, heartbeat_at = NULL, updated_at = ? WHERE id = ?")
      .run(Math.max(0, task.attempts - 1), reason.slice(0, 4_000), runAfter, at, taskId);
    closeRun(db, taskId, "deferred", at, options.usage ?? {}, reason.slice(0, 4_000));
    logActivity(db, { at, actor: task.role, kind: "task.deferred", subject: `task:${taskId}`, message: `${task.kind} put back until ${runAfter}: ${reason.slice(0, 300)}` });
    return true;
  });
}

/**
 * Find running tasks whose worker has gone quiet (no heartbeat for
 * `silenceSeconds`) or that have outrun their own timeout, and put them back
 * through `fail`. This is how a crashed worker or a killed process is survived.
 */
export function reapStalled(db: Database, silenceSeconds = 120, at: string = nowIso()): { taskId: string; reason: string; status: TaskStatus }[] {
  const reaped: { taskId: string; reason: string; status: TaskStatus }[] = [];
  const now = Date.parse(at);
  for (const row of db.prepare("SELECT * FROM tasks WHERE status = 'running'").all()) {
    const task = toTask(row);
    const started = db.prepare("SELECT started_at FROM task_runs WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(task.id)?.started_at as string | undefined;
    const silent = task.heartbeatAt === undefined || now - Date.parse(task.heartbeatAt) > silenceSeconds * 1000;
    const overtime = started !== undefined && now - Date.parse(started) > task.timeoutSeconds * 1000;
    if (!silent && !overtime) continue;
    const reason = overtime ? `ran past its ${task.timeoutSeconds}s limit` : `no heartbeat for more than ${silenceSeconds}s`;
    const status = fail(db, task.id, task.claimedBy ?? "", reason, { outcome: overtime ? "timed_out" : "stalled", at });
    if (status !== undefined) reaped.push({ taskId: task.id, reason, status });
  }
  return reaped;
}

export type QueueCounts = Record<TaskStatus, number>;
export function queueCounts(db: Database): QueueCounts {
  const counts: QueueCounts = { queued: 0, running: 0, succeeded: 0, failed: 0, dead: 0, cancelled: 0 };
  for (const row of db.prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status").all()) {
    counts[row.status as TaskStatus] = Number(row.n);
  }
  return counts;
}

/** What the lab has spent today (UTC), from the runs it recorded. */
export function spendToday(db: Database, at: string = nowIso()): { usd: number; runs: number } {
  const row = db.prepare("SELECT usd, runs FROM spend WHERE day = ?").get(at.slice(0, 10));
  return { usd: Number(row?.usd ?? 0), runs: Number(row?.runs ?? 0) };
}
