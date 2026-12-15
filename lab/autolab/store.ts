/**
 * The autonomous lab's persistent store: one SQLite file.
 *
 * Everything the lab knows and everything it is doing lives here, not in a
 * conversation: the task queue, every run of every worker, research findings,
 * hypotheses, experiments (failed ones included), implementations, benchmark
 * and production metrics, spend, and an activity log. A worker that dies
 * loses nothing that was written; a restarted orchestrator picks up exactly
 * where the file says things stand.
 *
 * Why SQLite and not PostgreSQL + pg-boss (the stated preference): the machine
 * this runs on has no PostgreSQL, Docker or Redis, and the repository has no
 * database dependency at all - every durable thing in Mesh is a local file.
 * Node's built-in `node:sqlite` gives transactions, a write-ahead log, and
 * safe access from several processes with no server to install, supervise or
 * back up. The schema below is plain SQL with nothing SQLite-only in the
 * tables themselves (full-text search is a separate virtual table), so a
 * PostgreSQL store can replace this module behind the same functions if the
 * lab ever runs on more than one machine.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// `node:sqlite` is loaded through require so a Node build without it fails
// here with a clear message instead of at import time.
type Statement = {
  run: (...params: unknown[]) => { changes: number | bigint; lastInsertRowid: number | bigint };
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Record<string, unknown>[];
};
export type Database = {
  exec: (sql: string) => void;
  prepare: (sql: string) => Statement;
  close: () => void;
};

export function sqliteAvailable(): boolean {
  try {
    createRequire(import.meta.url)("node:sqlite");
    return true;
  } catch {
    return false;
  }
}

/** Where the lab keeps its state. Outside the repository, so every worktree and the daemon share it. */
export function autolabHome(): string {
  return process.env.MESH_AUTOLAB_HOME ?? join(homedir(), ".mesh-autolab");
}

const MIGRATIONS: string[] = [
  // 1: the queue, the knowledge base, the record of work
  `
  CREATE TABLE tasks (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL,              -- e.g. scout.discover, research.investigate
    role          TEXT NOT NULL,              -- which specialist may claim it
    title         TEXT NOT NULL,
    payload       TEXT NOT NULL DEFAULT '{}', -- JSON input
    status        TEXT NOT NULL DEFAULT 'queued', -- queued | running | succeeded | failed | dead | cancelled
    priority      INTEGER NOT NULL DEFAULT 50,    -- higher runs first
    dedupe_key    TEXT,                       -- at most one live task per key
    depends_on    TEXT NOT NULL DEFAULT '[]', -- JSON array of task ids that must succeed first
    attempts      INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL DEFAULT 3,
    run_after     TEXT NOT NULL,              -- not before this instant (retry backoff, schedules)
    timeout_s     INTEGER NOT NULL DEFAULT 900,
    budget_usd    REAL NOT NULL DEFAULT 0,    -- ceiling for one attempt
    claimed_by    TEXT,
    heartbeat_at  TEXT,
    parent_task   TEXT,
    result        TEXT,                       -- JSON output of the successful attempt
    error         TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE INDEX tasks_claim ON tasks (status, role, priority DESC, created_at);
  CREATE UNIQUE INDEX tasks_live_dedupe ON tasks (dedupe_key)
    WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');

  CREATE TABLE task_runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     TEXT NOT NULL REFERENCES tasks(id),
    attempt     INTEGER NOT NULL,
    worker_id   TEXT NOT NULL,
    pid         INTEGER,
    started_at  TEXT NOT NULL,
    finished_at TEXT,
    outcome     TEXT,                         -- succeeded | failed | timed_out | stalled | crashed
    cost_usd    REAL NOT NULL DEFAULT 0,
    tokens_in   INTEGER NOT NULL DEFAULT 0,
    tokens_out  INTEGER NOT NULL DEFAULT 0,
    log_path    TEXT,
    error       TEXT
  );
  CREATE INDEX task_runs_task ON task_runs (task_id);

  CREATE TABLE workers (
    id           TEXT PRIMARY KEY,
    role         TEXT NOT NULL,
    pid          INTEGER,
    status       TEXT NOT NULL,               -- idle | busy | gone
    current_task TEXT,
    started_at   TEXT NOT NULL,
    heartbeat_at TEXT NOT NULL
  );

  CREATE TABLE findings (
    id            TEXT PRIMARY KEY,
    topic         TEXT NOT NULL,
    description   TEXT NOT NULL,
    problem       TEXT,
    technique     TEXT,
    evidence      TEXT NOT NULL DEFAULT '[]', -- JSON: [{claim, basis: established|reported|speculative, source}]
    sources       TEXT NOT NULL DEFAULT '[]', -- JSON: [{title, url, read: boolean}]
    limitations   TEXT,
    recommended_experiments TEXT NOT NULL DEFAULT '[]',
    relevance     TEXT,                       -- why it matters to Mesh
    expected_impact TEXT,                     -- high | medium | low
    discovered_by TEXT NOT NULL,
    discovered_at TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'discovered', -- discovered | researching | credible | not_credible | duplicate | exhausted
    fingerprint   TEXT NOT NULL UNIQUE,
    duplicate_of  TEXT,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE hypotheses (
    id            TEXT PRIMARY KEY,
    finding_id    TEXT REFERENCES findings(id),
    statement     TEXT NOT NULL,              -- measurable: metric, direction, threshold
    proposed_change TEXT NOT NULL,
    metric        TEXT NOT NULL,              -- the benchmark metric it moves
    threshold     REAL NOT NULL,              -- minimum improvement, in the metric's unit
    guardrails    TEXT NOT NULL DEFAULT '[]', -- JSON: what must not get worse
    expected_benefits TEXT,
    expected_risks TEXT,
    benchmark_requirements TEXT NOT NULL DEFAULT '[]',
    complexity    TEXT,                       -- small | medium | large
    priority      INTEGER NOT NULL DEFAULT 50,
    status        TEXT NOT NULL DEFAULT 'proposed', -- proposed | scheduled | testing | supported | refuted | abandoned
    created_by    TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE experiments (
    id            TEXT PRIMARY KEY,
    hypothesis_id TEXT NOT NULL REFERENCES hypotheses(id),
    title         TEXT NOT NULL,
    baseline_ref  TEXT,                       -- git commit the experiment is compared against
    branch        TEXT,
    worktree      TEXT,
    head_ref      TEXT,                       -- git commit of the experiment
    benchmark_version TEXT,
    build         TEXT,                       -- JSON: what the builder says it did (a claim, not a result)
    results       TEXT,                       -- JSON: the evaluator's own measurements
    evaluation    TEXT,                       -- JSON: verdict + reasons
    red_team      TEXT,                       -- JSON: verdict + findings
    status        TEXT NOT NULL DEFAULT 'planned',
      -- planned | building | built | evaluating | red_team | approved | rejected | failed | pr_ready | pr_open | merged
    failure_reason TEXT,
    lessons       TEXT,
    retry_justified INTEGER,                  -- 0 | 1, set when it fails
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE implementations (
    id            TEXT PRIMARY KEY,
    experiment_id TEXT NOT NULL REFERENCES experiments(id),
    branch        TEXT NOT NULL,
    commits       TEXT NOT NULL DEFAULT '[]',
    pr_url        TEXT,
    pr_number     INTEGER,
    pr_body_path  TEXT,
    tests         TEXT,                       -- JSON
    status        TEXT NOT NULL DEFAULT 'pr_ready', -- pr_ready | pr_open | approved | merged | deployed | rolled_back | closed
    approved_by   TEXT,
    merged_at     TEXT,
    production    TEXT,                       -- JSON: what monitoring saw after deployment
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE metrics (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    at            TEXT NOT NULL,
    source        TEXT NOT NULL,              -- benchmark | production
    basis         TEXT NOT NULL,              -- SIMULATOR | LIVE
    experiment_id TEXT,
    arm           TEXT,                       -- baseline | experiment
    workload      TEXT NOT NULL,
    git_ref       TEXT,
    input_tokens  REAL, output_tokens REAL, total_tokens REAL,
    api_calls     REAL,
    cost_units    REAL,                       -- billed cost in base-input-token units (simulator) or USD (live)
    cost_per_success REAL,
    latency_ms    REAL,
    completion_rate REAL,
    quality       REAL,
    error_rate    REAL,
    retry_rate    REAL
  );
  CREATE INDEX metrics_exp ON metrics (experiment_id, arm);

  CREATE TABLE activity (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          TEXT NOT NULL,
    actor       TEXT NOT NULL,               -- orchestrator | scout | ... | human
    kind        TEXT NOT NULL,
    subject     TEXT,                        -- e.g. task:<id>, finding:<id>
    message     TEXT NOT NULL,
    data        TEXT
  );

  CREATE TABLE spend (
    day    TEXT PRIMARY KEY,                  -- YYYY-MM-DD (UTC)
    usd    REAL NOT NULL DEFAULT 0,
    runs   INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE VIRTUAL TABLE knowledge_fts USING fts5(kind UNINDEXED, ref UNINDEXED, text);
  `,
  // 2 (2026-11-29): the lab works from sandbox results. The scout, researcher,
  // designer, builder, red-team, evaluator and maintainer roles are retired.
  // Work of theirs that was still waiting is cancelled, not deleted, and
  // hypotheses written for the simulated bench are set aside, so the record
  // stays. Findings and experiments are untouched.
  `
  UPDATE tasks SET status = 'cancelled', error = 'role retired 2026-11-29: the lab now works from sandbox results',
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE status = 'queued' AND role IN ('scout', 'researcher', 'designer', 'builder', 'red-team', 'evaluator', 'maintainer');
  UPDATE hypotheses SET status = 'abandoned', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE status IN ('proposed', 'scheduled') AND metric != 'sandboxCost';
  `,
];

/** Open (and if needed create and migrate) the lab's database. */
export function openStore(path: string = join(autolabHome(), "autolab.db")): Database {
  const sqlite = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => Database };
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new sqlite.DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  for (let next = version; next < MIGRATIONS.length; next += 1) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(MIGRATIONS[next]!);
      db.exec(`PRAGMA user_version = ${next + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return db;
}

/** Run `work` in one write transaction; roll back on any throw. */
export function transaction<T>(db: Database, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  }
}

export const nowIso = (): string => new Date().toISOString();

let counter = 0;
/** A short, sortable, collision-safe id: prefix, time, process, sequence. */
export function newId(prefix: string): string {
  counter = (counter + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}${process.pid.toString(36)}${counter.toString(36).padStart(3, "0")}${Math.floor(Math.random() * 1296).toString(36).padStart(2, "0")}`;
}

export const json = (value: unknown): string => JSON.stringify(value ?? null);
export function parse<T>(text: unknown, fallback: T): T {
  if (typeof text !== "string" || text === "") return fallback;
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

/** Append one line to the activity log. Every agent and the orchestrator write here. */
export function logActivity(
  db: Database,
  entry: { actor: string; kind: string; message: string; subject?: string; data?: unknown; at?: string },
): void {
  db.prepare("INSERT INTO activity (at, actor, kind, subject, message, data) VALUES (?, ?, ?, ?, ?, ?)")
    .run(entry.at ?? nowIso(), entry.actor, entry.kind, entry.subject ?? null, entry.message, entry.data === undefined ? null : json(entry.data));
}

export function getSetting(db: Database, key: string): string | undefined {
  return db.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value as string | undefined;
}
export function setSetting(db: Database, key: string, value: string): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}
