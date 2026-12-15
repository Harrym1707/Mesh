/**
 * The knowledge engine: what the lab has found, proposed, tried and learned.
 *
 * Institutional memory is rows, not conversation. Every agent is handed what
 * the lab already knows about its subject before it starts (`recall`), and
 * what it finds is written back when it finishes. A failed experiment stays
 * here with its reason and its lesson, so the same dead end is not walked
 * twice; a finding that restates an earlier one is recognised as a duplicate
 * instead of becoming a second research stream.
 */

import { createHash } from "node:crypto";
import { json, logActivity, newId, nowIso, parse, type Database } from "./store.js";

// ---------------------------------------------------------------------------
// Text similarity for duplicate detection
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(("a an and are as at be by for from has have in into is it its of on or that the their this to was were which with " +
  "use using used via can could should would may might more less than then when where how what why not no new").split(" "));

/** Lower-cased content words, crudely stemmed. */
export function keywords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9-]+/g) ?? [])
    .filter((word) => word.length > 2 && !STOPWORDS.has(word))
    .map((word) => word.replace(/(ing|ed|es|s)$/u, ""));
}

/** A stable fingerprint of a topic: its sorted distinct keywords, hashed. */
export function topicFingerprint(topic: string): string {
  const words = [...new Set(keywords(topic))].sort();
  return createHash("sha256").update(words.join(" ")).digest("hex").slice(0, 24);
}

/** Jaccard overlap of two texts' keyword sets, 0..1. */
export function similarity(left: string, right: string): number {
  const a = new Set(keywords(left));
  const b = new Set(keywords(right));
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Two findings this alike are treated as the same research. */
export const DUPLICATE_THRESHOLD = 0.6;

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

export type Evidence = { claim: string; basis: "established" | "reported" | "speculative"; source?: string };
export type Source = { title: string; url?: string; read?: boolean };

export type Finding = {
  id: string;
  topic: string;
  description: string;
  problem?: string;
  technique?: string;
  evidence: Evidence[];
  sources: Source[];
  limitations?: string;
  recommendedExperiments: string[];
  relevance?: string;
  expectedImpact?: string;
  discoveredBy: string;
  discoveredAt: string;
  status: "discovered" | "researching" | "credible" | "not_credible" | "duplicate" | "exhausted";
  duplicateOf?: string;
};

function toFinding(row: Record<string, unknown>): Finding {
  return {
    id: row.id as string,
    topic: row.topic as string,
    description: row.description as string,
    ...(row.problem ? { problem: row.problem as string } : {}),
    ...(row.technique ? { technique: row.technique as string } : {}),
    evidence: parse<Evidence[]>(row.evidence, []),
    sources: parse<Source[]>(row.sources, []),
    ...(row.limitations ? { limitations: row.limitations as string } : {}),
    recommendedExperiments: parse<string[]>(row.recommended_experiments, []),
    ...(row.relevance ? { relevance: row.relevance as string } : {}),
    ...(row.expected_impact ? { expectedImpact: row.expected_impact as string } : {}),
    discoveredBy: row.discovered_by as string,
    discoveredAt: row.discovered_at as string,
    status: row.status as Finding["status"],
    ...(row.duplicate_of ? { duplicateOf: row.duplicate_of as string } : {}),
  };
}

function index(db: Database, kind: string, ref: string, text: string): void {
  db.prepare("DELETE FROM knowledge_fts WHERE kind = ? AND ref = ?").run(kind, ref);
  db.prepare("INSERT INTO knowledge_fts (kind, ref, text) VALUES (?, ?, ?)").run(kind, ref, text);
}

export function getFinding(db: Database, id: string): Finding | undefined {
  const row = db.prepare("SELECT * FROM findings WHERE id = ?").get(id);
  return row === undefined ? undefined : toFinding(row);
}

export function listFindings(db: Database, status?: Finding["status"]): Finding[] {
  const rows = status === undefined
    ? db.prepare("SELECT * FROM findings ORDER BY discovered_at DESC").all()
    : db.prepare("SELECT * FROM findings WHERE status = ? ORDER BY discovered_at DESC").all(status);
  return rows.map(toFinding);
}

/** The existing finding a new topic duplicates, if any: same fingerprint, or keyword overlap past the threshold. */
export function findDuplicateFinding(db: Database, topic: string, description = ""): Finding | undefined {
  const exact = db.prepare("SELECT * FROM findings WHERE fingerprint = ?").get(topicFingerprint(topic));
  if (exact !== undefined) return toFinding(exact);
  let best: { finding: Finding; score: number } | undefined;
  for (const finding of listFindings(db)) {
    if (finding.status === "duplicate") continue;
    const score = Math.max(
      similarity(topic, finding.topic),
      similarity(`${topic} ${description}`, `${finding.topic} ${finding.description}`),
    );
    if (score >= DUPLICATE_THRESHOLD && (best === undefined || score > best.score)) best = { finding, score };
  }
  return best?.finding;
}

export type NewFinding = {
  topic: string;
  description: string;
  problem?: string;
  technique?: string;
  evidence?: Evidence[];
  sources?: Source[];
  relevance?: string;
  expectedImpact?: string;
  discoveredBy: string;
};

/**
 * Record a discovery. If the lab already holds it, nothing new is stored: the
 * earlier finding is returned with `duplicate: true` and the attempt is logged,
 * so a Scout that keeps rediscovering the same idea is visible.
 */
export function recordFinding(db: Database, finding: NewFinding, at: string = nowIso()): { finding: Finding; duplicate: boolean } {
  const existing = findDuplicateFinding(db, finding.topic, finding.description);
  if (existing !== undefined) {
    logActivity(db, { at, actor: finding.discoveredBy, kind: "finding.duplicate", subject: `finding:${existing.id}`, message: `"${finding.topic}" is already known as "${existing.topic}" (${existing.status})` });
    return { finding: existing, duplicate: true };
  }
  const id = newId("find");
  db.prepare(`INSERT INTO findings (id, topic, description, problem, technique, evidence, sources, relevance, expected_impact,
      discovered_by, discovered_at, fingerprint, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, finding.topic, finding.description, finding.problem ?? null, finding.technique ?? null, json(finding.evidence ?? []),
    json(finding.sources ?? []), finding.relevance ?? null, finding.expectedImpact ?? null, finding.discoveredBy, at,
    topicFingerprint(finding.topic), at,
  );
  index(db, "finding", id, `${finding.topic}\n${finding.description}\n${finding.technique ?? ""}\n${finding.problem ?? ""}`);
  logActivity(db, { at, actor: finding.discoveredBy, kind: "finding.recorded", subject: `finding:${id}`, message: finding.topic });
  return { finding: getFinding(db, id)!, duplicate: false };
}

/** The Researcher's verdict and what it learned, written onto the finding. */
export function updateFinding(
  db: Database,
  id: string,
  update: Partial<Pick<Finding, "status" | "problem" | "technique" | "evidence" | "sources" | "limitations" | "recommendedExperiments" | "relevance" | "expectedImpact" | "description">>,
  actor: string,
  at: string = nowIso(),
): Finding {
  const current = getFinding(db, id);
  if (current === undefined) throw new Error(`No finding ${id}.`);
  const next = { ...current, ...update };
  db.prepare(`UPDATE findings SET description = ?, problem = ?, technique = ?, evidence = ?, sources = ?, limitations = ?,
      recommended_experiments = ?, relevance = ?, expected_impact = ?, status = ?, updated_at = ? WHERE id = ?`).run(
    next.description, next.problem ?? null, next.technique ?? null, json(next.evidence), json(next.sources), next.limitations ?? null,
    json(next.recommendedExperiments), next.relevance ?? null, next.expectedImpact ?? null, next.status, at, id,
  );
  index(db, "finding", id, `${next.topic}\n${next.description}\n${next.technique ?? ""}\n${next.problem ?? ""}\n${next.limitations ?? ""}`);
  if (update.status !== undefined && update.status !== current.status) {
    logActivity(db, { at, actor, kind: `finding.${update.status}`, subject: `finding:${id}`, message: next.topic });
  }
  return getFinding(db, id)!;
}

// ---------------------------------------------------------------------------
// Hypotheses
// ---------------------------------------------------------------------------

export type Hypothesis = {
  id: string;
  findingId?: string;
  statement: string;
  proposedChange: string;
  metric: string;
  threshold: number;
  guardrails: string[];
  expectedBenefits?: string;
  expectedRisks?: string;
  benchmarkRequirements: string[];
  complexity?: string;
  priority: number;
  status: "proposed" | "scheduled" | "testing" | "supported" | "refuted" | "abandoned";
  createdBy: string;
  createdAt: string;
};

function toHypothesis(row: Record<string, unknown>): Hypothesis {
  return {
    id: row.id as string,
    ...(row.finding_id ? { findingId: row.finding_id as string } : {}),
    statement: row.statement as string,
    proposedChange: row.proposed_change as string,
    metric: row.metric as string,
    threshold: Number(row.threshold),
    guardrails: parse<string[]>(row.guardrails, []),
    ...(row.expected_benefits ? { expectedBenefits: row.expected_benefits as string } : {}),
    ...(row.expected_risks ? { expectedRisks: row.expected_risks as string } : {}),
    benchmarkRequirements: parse<string[]>(row.benchmark_requirements, []),
    ...(row.complexity ? { complexity: row.complexity as string } : {}),
    priority: Number(row.priority),
    status: row.status as Hypothesis["status"],
    createdBy: row.created_by as string,
    createdAt: row.created_at as string,
  };
}

/** Words that make a hypothesis unmeasurable when they stand in for a number. */
const VAGUE = /\b(improve|better|optimi[sz]e|enhance|more efficient|efficiency)\b/i;

/**
 * A hypothesis must be testable: it names a metric the benchmark reports, a
 * numeric threshold, and at least one guardrail. Returns the reasons it is
 * not, or an empty list.
 */
export function hypothesisProblems(
  hypothesis: Pick<Hypothesis, "statement" | "metric" | "threshold" | "guardrails">,
  knownMetrics: readonly string[],
): string[] {
  const problems: string[] = [];
  if (!knownMetrics.includes(hypothesis.metric)) problems.push(`metric "${hypothesis.metric}" is not one the benchmark reports (${knownMetrics.join(", ")})`);
  if (!Number.isFinite(hypothesis.threshold) || hypothesis.threshold <= 0) problems.push("threshold must be a positive number");
  if (!/\d/.test(hypothesis.statement)) problems.push("the statement names no number");
  if (VAGUE.test(hypothesis.statement) && !/\d/.test(hypothesis.statement)) problems.push("the statement is vague");
  if (hypothesis.guardrails.length === 0) problems.push("no guardrail says what must not get worse");
  return problems;
}

export function recordHypothesis(
  db: Database,
  hypothesis: Omit<Hypothesis, "id" | "status" | "createdAt" | "priority"> & { priority?: number },
  at: string = nowIso(),
): Hypothesis {
  const id = newId("hyp");
  db.prepare(`INSERT INTO hypotheses (id, finding_id, statement, proposed_change, metric, threshold, guardrails, expected_benefits,
      expected_risks, benchmark_requirements, complexity, priority, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, hypothesis.findingId ?? null, hypothesis.statement, hypothesis.proposedChange, hypothesis.metric, hypothesis.threshold,
    json(hypothesis.guardrails), hypothesis.expectedBenefits ?? null, hypothesis.expectedRisks ?? null,
    json(hypothesis.benchmarkRequirements), hypothesis.complexity ?? null, hypothesis.priority ?? 50, hypothesis.createdBy, at, at,
  );
  index(db, "hypothesis", id, `${hypothesis.statement}\n${hypothesis.proposedChange}`);
  logActivity(db, { at, actor: hypothesis.createdBy, kind: "hypothesis.recorded", subject: `hypothesis:${id}`, message: hypothesis.statement });
  return getHypothesis(db, id)!;
}

export function getHypothesis(db: Database, id: string): Hypothesis | undefined {
  const row = db.prepare("SELECT * FROM hypotheses WHERE id = ?").get(id);
  return row === undefined ? undefined : toHypothesis(row);
}

export function listHypotheses(db: Database, status?: Hypothesis["status"]): Hypothesis[] {
  const rows = status === undefined
    ? db.prepare("SELECT * FROM hypotheses ORDER BY priority DESC, created_at").all()
    : db.prepare("SELECT * FROM hypotheses WHERE status = ? ORDER BY priority DESC, created_at").all(status);
  return rows.map(toHypothesis);
}

/** Fill in what a hypothesis turned out to be once its lever was chosen and built. */
export function describeHypothesis(
  db: Database,
  id: string,
  update: { statement?: string; proposedChange?: string; expectedBenefits?: string; expectedRisks?: string; threshold?: number },
  actor: string,
  at: string = nowIso(),
): Hypothesis {
  const before = getHypothesis(db, id);
  if (before === undefined) throw new Error(`No hypothesis ${id}.`);
  db.prepare("UPDATE hypotheses SET statement = ?, proposed_change = ?, expected_benefits = ?, expected_risks = ?, threshold = ?, updated_at = ? WHERE id = ?").run(
    update.statement ?? before.statement, update.proposedChange ?? before.proposedChange, update.expectedBenefits ?? before.expectedBenefits ?? null,
    update.expectedRisks ?? before.expectedRisks ?? null, update.threshold ?? before.threshold, at, id,
  );
  const after = getHypothesis(db, id)!;
  index(db, "hypothesis", id, `${after.statement}\n${after.proposedChange}`);
  logActivity(db, { at, actor, kind: "hypothesis.described", subject: `hypothesis:${id}`, message: after.statement });
  return after;
}

export function setHypothesisStatus(db: Database, id: string, status: Hypothesis["status"], actor: string, at: string = nowIso()): void {
  db.prepare("UPDATE hypotheses SET status = ?, updated_at = ? WHERE id = ?").run(status, at, id);
  logActivity(db, { at, actor, kind: `hypothesis.${status}`, subject: `hypothesis:${id}`, message: getHypothesis(db, id)?.statement ?? id });
}

// ---------------------------------------------------------------------------
// Experiments and implementations
// ---------------------------------------------------------------------------

export type ExperimentStatus =
  | "planned" | "building" | "built" | "evaluating" | "red_team" | "approved" | "rejected" | "failed" | "held" | "pr_ready" | "pr_open" | "merged";

export type Experiment = {
  id: string;
  hypothesisId: string;
  title: string;
  baselineRef?: string;
  branch?: string;
  worktree?: string;
  headRef?: string;
  benchmarkVersion?: string;
  build?: Record<string, unknown>;
  results?: Record<string, unknown>;
  evaluation?: Record<string, unknown>;
  redTeam?: Record<string, unknown>;
  status: ExperimentStatus;
  failureReason?: string;
  lessons?: string;
  retryJustified?: boolean;
  createdAt: string;
  updatedAt: string;
};

function toExperiment(row: Record<string, unknown>): Experiment {
  const optional = <T>(key: string, value: T | undefined): Record<string, T> => (value === undefined || value === null ? {} : { [key]: value });
  return {
    id: row.id as string,
    hypothesisId: row.hypothesis_id as string,
    title: row.title as string,
    ...optional("baselineRef", row.baseline_ref as string | undefined),
    ...optional("branch", row.branch as string | undefined),
    ...optional("worktree", row.worktree as string | undefined),
    ...optional("headRef", row.head_ref as string | undefined),
    ...optional("benchmarkVersion", row.benchmark_version as string | undefined),
    ...optional("build", parse<Record<string, unknown> | undefined>(row.build, undefined)),
    ...optional("results", parse<Record<string, unknown> | undefined>(row.results, undefined)),
    ...optional("evaluation", parse<Record<string, unknown> | undefined>(row.evaluation, undefined)),
    ...optional("redTeam", parse<Record<string, unknown> | undefined>(row.red_team, undefined)),
    status: row.status as ExperimentStatus,
    ...optional("failureReason", row.failure_reason as string | undefined),
    ...optional("lessons", row.lessons as string | undefined),
    ...(row.retry_justified === null || row.retry_justified === undefined ? {} : { retryJustified: Number(row.retry_justified) === 1 }),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  } as Experiment;
}

export function createExperiment(db: Database, hypothesisId: string, title: string, actor: string, at: string = nowIso()): Experiment {
  const id = newId("exp");
  db.prepare("INSERT INTO experiments (id, hypothesis_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, hypothesisId, title, at, at);
  logActivity(db, { at, actor, kind: "experiment.planned", subject: `experiment:${id}`, message: title });
  return getExperiment(db, id)!;
}

export function getExperiment(db: Database, id: string): Experiment | undefined {
  const row = db.prepare("SELECT * FROM experiments WHERE id = ?").get(id);
  return row === undefined ? undefined : toExperiment(row);
}

export function listExperiments(db: Database, status?: ExperimentStatus): Experiment[] {
  const rows = status === undefined
    ? db.prepare("SELECT * FROM experiments ORDER BY created_at DESC").all()
    : db.prepare("SELECT * FROM experiments WHERE status = ? ORDER BY created_at DESC").all(status);
  return rows.map(toExperiment);
}

const EXPERIMENT_COLUMNS: Record<string, string> = {
  title: "title", baselineRef: "baseline_ref", branch: "branch", worktree: "worktree", headRef: "head_ref", benchmarkVersion: "benchmark_version",
  build: "build", results: "results", evaluation: "evaluation", redTeam: "red_team", status: "status",
  failureReason: "failure_reason", lessons: "lessons", retryJustified: "retry_justified",
};

export function updateExperiment(db: Database, id: string, update: Partial<Omit<Experiment, "id" | "hypothesisId" | "createdAt" | "updatedAt">>, actor: string, at: string = nowIso()): Experiment {
  const before = getExperiment(db, id);
  if (before === undefined) throw new Error(`No experiment ${id}.`);
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, value] of Object.entries(update)) {
    const column = EXPERIMENT_COLUMNS[key];
    if (column === undefined || value === undefined) continue;
    sets.push(`${column} = ?`);
    params.push(typeof value === "object" ? json(value) : typeof value === "boolean" ? (value ? 1 : 0) : value);
  }
  if (sets.length > 0) db.prepare(`UPDATE experiments SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...params, at, id);
  const after = getExperiment(db, id)!;
  if (update.status !== undefined && update.status !== before.status) {
    logActivity(db, {
      at, actor, kind: `experiment.${update.status}`, subject: `experiment:${id}`,
      message: `${after.title}${update.failureReason ? `: ${update.failureReason}` : ""}`,
    });
  }
  index(db, "experiment", id, `${after.title}\n${after.failureReason ?? ""}\n${after.lessons ?? ""}\n${JSON.stringify(after.evaluation ?? {})}`);
  return after;
}

// ---------------------------------------------------------------------------
// Recall: what an agent is told before it starts
// ---------------------------------------------------------------------------

export type Recalled = { kind: string; ref: string; summary: string };

/** Search the knowledge base for a subject. Full-text first, keyword overlap as a fallback. */
export function recall(db: Database, subject: string, limit = 8): Recalled[] {
  const words = [...new Set(keywords(subject))].slice(0, 12);
  if (words.length === 0) return [];
  const out: Recalled[] = [];
  const seen = new Set<string>();
  const add = (kind: string, ref: string): void => {
    const key = `${kind}:${ref}`;
    if (seen.has(key) || out.length >= limit) return;
    seen.add(key);
    if (kind === "finding") {
      const finding = getFinding(db, ref);
      if (finding) out.push({ kind, ref, summary: `[finding, ${finding.status}] ${finding.topic}: ${finding.description.slice(0, 300)}${finding.limitations ? ` Limits: ${finding.limitations.slice(0, 200)}` : ""}` });
    } else if (kind === "hypothesis") {
      const hypothesis = getHypothesis(db, ref);
      if (hypothesis) out.push({ kind, ref, summary: `[hypothesis, ${hypothesis.status}] ${hypothesis.statement}` });
    } else if (kind === "experiment") {
      const experiment = getExperiment(db, ref);
      if (experiment) {
        out.push({
          kind, ref,
          summary: `[experiment, ${experiment.status}] ${experiment.title}` +
            (experiment.failureReason ? ` FAILED: ${experiment.failureReason.slice(0, 300)}` : "") +
            (experiment.lessons ? ` Lesson: ${experiment.lessons.slice(0, 300)}` : ""),
        });
      }
    }
  };
  try {
    const query = words.map((word) => `"${word.replace(/"/g, "")}"*`).join(" OR ");
    for (const row of db.prepare("SELECT kind, ref FROM knowledge_fts WHERE knowledge_fts MATCH ? ORDER BY rank LIMIT ?").all(query, limit * 3)) {
      add(row.kind as string, row.ref as string);
    }
  } catch {
    // A query the full-text engine rejects falls through to the scan below.
  }
  if (out.length < limit) {
    const scored = listFindings(db).map((finding) => ({ finding, score: similarity(subject, `${finding.topic} ${finding.description}`) }))
      .filter((entry) => entry.score > 0.15).sort((a, b) => b.score - a.score);
    for (const { finding } of scored) add("finding", finding.id);
  }
  return out;
}

/** Recall rendered for a prompt. Always says so when the lab knows nothing. */
export function recallText(db: Database, subject: string, limit = 8): string {
  const recalled = recall(db, subject, limit);
  if (recalled.length === 0) return "The lab's knowledge base holds nothing on this subject yet.";
  return ["What the lab already knows on this subject (do not repeat this work; build on it or say why it is wrong):",
    ...recalled.map((entry) => `- ${entry.summary} (${entry.kind}:${entry.ref})`)].join("\n");
}
