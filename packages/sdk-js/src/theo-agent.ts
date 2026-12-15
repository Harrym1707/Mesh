import type { TokenPrice } from "../../core/dist/src/cost.js";
import {
  leversFor,
  projectSavings,
  type LeverContribution,
  type WorkloadProfile,
  type WorkloadSegment,
} from "../../core/dist/src/savings-model.js";
import type { BlindFeatures } from "./blind-features.js";
import {
  LIVE_TRIAL_GRADER,
  defaultPolicy,
  effectiveQualityCeiling,
  leverMayRunOnTrial,
  leverOnTrial,
  policyCoverage,
  publishLever,
  type TheoLever,
  type TheoLeverClass,
  type TheoPolicy,
} from "./theo-policy.js";

/**
 * Theo — the persistent, per-customer token-engineer agent.
 *
 * This is the running loop the R&D sketch (docs/rnd/theo-token-engineer-agent.md)
 * describes, built on primitives that already exist: blind features (Observe),
 * the savings model (Hypothesise), the replay gate (Prove), and the per-user
 * policy the proxy enforces (Decide). The prototype in evals/theo-loop.ts proved
 * the shape offline; this turns it into a stateful agent with memory and a
 * configurable autonomy level.
 *
 * Two invariants hold in code, not by trust:
 *
 *   1. **This module is pure.** It never reads the clock, the disk or the
 *      network, and it never calls a provider. Persistence lives in
 *      `theo-agent-store.ts`; proving a lever lives at the call site (the replay
 *      gate). The cycle CONSUMES proofs it is handed and never invents one.
 *
 *   2. **Theo never enables a saving he has not proven.** Only the three truly
 *      lossless levers run unconditionally (they cannot change the answer). Every
 *      other lever is withheld until a replay-gate proof shows, on the customer's
 *      own traffic, that quality held within the route's ceiling — and even then
 *      Theo only auto-publishes it at the `optimise` autonomy level. The
 *      enforcement point is `publishLever` in theo-policy.ts, which refuses a
 *      lossy lever with no gate proof.
 */

/**
 * How much Theo may do on his own, lowest to highest. This is the "Improve" dial
 * from the product guide:
 *
 *   observe   — identify opportunities, change nothing.
 *   recommend — auto-apply lossless; surface proven lossy levers as proposals.
 *   test      — recommend, and additionally initiate gate experiments (emit the
 *               requests for the next lossy candidates to prove).
 *   optimise  — auto-publish a lossy lever once it has a passing proof within the
 *               route's quality ceiling (pre-approved, reversible).
 */
export type TheoAutonomyLevel = "observe" | "recommend" | "test" | "optimise";

/** A lossy lever Theo believes is worth proving next. The share is a prior for
 * ORDERING only — it is never shown to the customer as a saving. */
export type TheoHypothesis = {
  lever: string;
  class: TheoLeverClass;
  priorSharePercent: number;
  rationale: string;
  /** What the lever would be published with (for a trim: the keyed hashes of the tools it may touch). */
  params?: Record<string, unknown>;
};

/** An opportunity the savings model sees that the proxy cannot yet enforce as a
 * discrete lever (new reducer code or an app-side change — the parked frontier). */
export type TheoFrontierOpportunity = {
  concept: string;
  priorSharePercent: number;
  note: string;
};

/** One replay-gate outcome, kept so a lever is never re-tested from scratch. */
export type TheoExperiment = {
  lever: string;
  ranAt: string;
  passed: boolean;
  savingPercent?: number;
  qualityDeltaPercent?: number;
  grader?: string;
  note?: string;
};

/** A proven lossy lever awaiting the customer's approval (recommend/test modes). */
export type TheoProposal = {
  lever: string;
  savingPercent: number;
  qualityDeltaPercent: number;
  grader: string;
  provenAt: string;
  message: string;
  /** The parameters the proof was measured with; published as they are. */
  params?: Record<string, unknown>;
  /**
   * Present when this is a proposal to START a live trial, not to apply a
   * proven lever: there is no proof yet, and `savingPercent` is zero. Accepting
   * it starts the trial (see `TheoTrial` in theo-policy.ts).
   */
  trial?: { minimumRequests: number };
};

export type TheoCycleLogEntry = {
  at: string;
  autonomy: TheoAutonomyLevel;
  observed: string;
  actions: number;
};

/** Everything Theo remembers about one customer's environment. Persisted as JSON. */
export type TheoMemory = {
  schemaVersion: 1;
  customer: string;
  autonomy: TheoAutonomyLevel;
  /** The live policy the proxy enforces. Theo's only lever on the world. */
  policy: TheoPolicy;
  /** The most recently observed workload shape. */
  profile?: WorkloadProfile;
  /** Ranked lossy candidates not yet active. */
  hypotheses: TheoHypothesis[];
  /** Opportunities beyond the enforceable repertoire. */
  frontier: TheoFrontierOpportunity[];
  /** Append-only log of gate outcomes. */
  experiments: TheoExperiment[];
  /** Open proposals the customer has not yet accepted or rejected. */
  proposals: TheoProposal[];
  /** Per applied lossy lever: the retry and failure rates measured when it was
   * proven, so a later rise in either can be detected as quality drift. */
  driftBaselines: Record<string, { retryRate: number; failureRate: number; at: string }>;
  /** Levers Theo auto-rolled-back after drift; not re-proposed this session. */
  rolledBack: string[];
  /** Proposals the customer turned down. Theo neither re-proves nor re-proposes
   * these until the customer asks him to reconsider. Optional so memory files
   * written before this field existed still load. */
  declined?: string[];
  log: TheoCycleLogEntry[];
  updatedAt: string;
};

/** What Theo sees this cycle. The profile comes from Observe (blind features);
 * the realised figures come from the ledger and feed the report only. */
export type TheoObservation = {
  profile: WorkloadProfile;
  price: TokenPrice;
  realisedSavingsUsd?: number;
  realisedSpendUsd?: number;
  /** Fraction of recent requests that were retries (duplicate of a prior one) —
   * a behavioural-drift signal. When it rises after a lever is applied, Theo
   * rolls that lever back. Omit it and that signal simply does not fire. */
  retryRate?: number;
  /** Fraction of recent requests that FAILED (provider error) — a second drift
   * signal, caught the same way. Omit it to ignore it. */
  failureRate?: number;
  /** Which tools the workload sends and which it calls (see `observeToolUse`).
   * Omit it and Theo neither proposes a tool-description trim nor adjusts one. */
  toolUse?: ToolUseProfile;
  /**
   * For each lever running on a live trial: what the ledger shows since the
   * trial began. `savingPercent` is what the lever's recorded saving comes to
   * as a share of what those requests would have cost without it. A trial with
   * no entry here is simply not judged this cycle.
   */
  trials?: Record<string, TrialEvidence>;
};

/** What happened on live traffic since a trial began, from the ledger alone. */
export type TrialEvidence = {
  requests: number;
  retryRate: number;
  failureRate: number;
  savingPercent?: number;
};

/** How many requests a live trial covers before Theo judges it. */
export const TRIAL_MINIMUM_REQUESTS = 50;

/** A measured gate result the caller obtained (from `replayGate`) and hands to
 * the cycle. Theo trusts the measurement; he never produces one himself. */
export type TheoProof = {
  lever: string;
  /** Measured saving on the customer's own traffic, from provider usage. */
  savingPercent: number;
  /** Measured quality delta; its magnitude is compared to the route ceiling. */
  qualityDeltaPercent: number;
  grader: string;
  provenAt: string;
  /** The parameters the lever was measured with. A proven lever is published
   * with exactly these, never with ones the proof did not cover. */
  params?: Record<string, unknown>;
};

export type TheoAction =
  | { kind: "lossless-active"; levers: string[] }
  | { kind: "policy-published"; version: number; lever: string }
  | { kind: "proposal-opened"; lever: string; savingPercent: number; qualityDeltaPercent: number }
  | { kind: "gate-requested"; levers: string[] }
  | { kind: "proof-rejected"; lever: string; reason: string }
  | { kind: "rolled-back"; lever: string; reason: string }
  | { kind: "tools-restored"; lever: string; restored: number; remaining: number }
  | { kind: "trial-proposed"; lever: string; minimumRequests: number }
  | { kind: "trial-passed"; lever: string; requests: number; savingPercent: number }
  | { kind: "trial-failed"; lever: string; requests: number; reason: string };

export type TheoCycleResult = {
  memory: TheoMemory;
  actions: TheoAction[];
  report: string;
};

/**
 * Savings-model CONCEPTS that map to a lever the proxy can actually enforce.
 * A concept absent here is a real opportunity Theo still reports, but one that
 * needs new reduction code or an app-side change — he will not pretend he can
 * flip it. Ids on the right must be valid `knownLeverIds()`.
 */
const ENFORCEABLE_BY_CONCEPT: Record<string, { lever: string; class: TheoLeverClass }> = {
  "tool-schema-compaction": { lever: "tool-schema-compaction", class: "lossless" },
  "duplicate-context-removal": { lever: "duplicate-context-removal", class: "lossless" },
  "tool-schema-description-trim": { lever: "tool-schema-description-trim", class: "lossy" },
  "history-compaction": { lever: "stale-history-compaction", class: "lossy" },
  "output-budget": { lever: "output-effort-low", class: "lossy" },
};

/**
 * The lever ids Theo authors himself: the default policy's lossless levers and
 * the levers he can prove and publish. His policy is the whole truth for these
 * (a lever he rolled back stays out); any other lever in a user's policy file
 * was put there by a person and is theirs to keep - see `keptOperatorLevers`.
 */
export function theoLeverIds(): string[] {
  const ids = new Set(defaultPolicy("", "").levers.map((lever) => lever.lever));
  for (const entry of Object.values(ENFORCEABLE_BY_CONCEPT)) ids.add(entry.lever);
  return [...ids];
}

/** Concepts already covered by an active lossless lever — neither a candidate nor
 * a frontier gap. `prefix-caching` is delivered by the active cache-prefix-repair. */
const ALREADY_COVERED_CONCEPTS = new Set(["prefix-caching"]);

/**
 * Concepts that HAVE an enforceable lever but that Theo cannot author himself,
 * because filling the lever's parameters needs content he is blind to (e.g. tool
 * names). These stay on the frontier — Theo surfaces the opportunity with the
 * exact operator step to enable it, rather than claiming new code is needed.
 */
const OPERATOR_CONFIGURED_CONCEPTS: Record<string, string> = {
  "unused-tool-removal":
    "An enforceable lever now exists (`unused-tool-removal`). Theo is content-blind and cannot name the tools, " +
    "so enable it with the tool names your workload never calls — the replay gate proves it on your traffic before billing.",
};

/** The lossy enforceable lever ids Theo can prove and adopt. */
const ENFORCEABLE_LOSSY = new Set(
  Object.values(ENFORCEABLE_BY_CONCEPT)
    .filter((entry) => entry.class === "lossy")
    .map((entry) => entry.lever),
);

/** How far the retry rate may rise above an applied lever's baseline before Theo
 * treats it as quality drift and rolls the lever back (absolute fraction).
 * Exported so surfaces (e.g. the dashboard's health panel) flag "watch" against
 * the SAME line Theo actually rolls back on — one source of truth, not a copy. */
export const DRIFT_RISE_THRESHOLD = 0.05;

/** How many of the MOST RECENT ledger events the drift signals are measured
 * over. A whole-history rate dilutes a fresh regression until it can no longer
 * cross the threshold; a bounded window caps that dilution, so a rise shows
 * within this many requests however long the history is. Untuned, like the
 * threshold above. */
export const DRIFT_WINDOW_EVENTS = 200;

export type DriftRates = {
  /** Events the rates were measured over (at most the window). */
  sampleSize: number;
  retryRate: number;
  failureRate: number;
};

/**
 * The two behavioural-drift signals over the most recent `windowEvents` ledger
 * events: the share that were byte-identical retries and the share that failed
 * at the provider. Pure. The ONE definition shared by Theo's rollback check and
 * the dashboard's health panel, so the two can never disagree.
 */
export function recentDriftRates(
  events: readonly { timestamp: string; status: string; duplicateOfRequestId?: string }[],
  windowEvents: number = DRIFT_WINDOW_EVENTS,
): DriftRates {
  const size = Math.max(1, Math.floor(windowEvents));
  // Spools are per application, so order by time before taking the tail.
  const recent = [...events]
    .sort((a, b) => {
      const left = a.timestamp ?? "";
      const right = b.timestamp ?? "";
      return left < right ? -1 : left > right ? 1 : 0;
    })
    .slice(-size);
  const n = recent.length;
  if (n === 0) return { sampleSize: 0, retryRate: 0, failureRate: 0 };
  return {
    sampleSize: n,
    retryRate: recent.filter((event) => event.duplicateOfRequestId !== undefined).length / n,
    failureRate: recent.filter((event) => event.status === "failed").length / n,
  };
}

function zeroSegments(): Record<WorkloadSegment, number> {
  return { toolSchemas: 0, systemPrompt: 0, retrievedContext: 0, history: 0, userTurn: 0, output: 0 };
}

/**
 * OBSERVE — fold blind features into a workload profile. Learned from irreversible
 * features only; no prompt, code or response is ever read. Output tokens are not
 * present in a request, so they are supplied from the ledger (mean per request).
 */
export function observeWorkload(
  features: readonly BlindFeatures[],
  options: { name?: string; outputTokensMean?: number } = {},
): WorkloadProfile {
  const name = options.name ?? "observed";
  const n = features.length;
  if (n === 0) {
    return { name, requests: 1, segments: zeroSegments(), stableSegments: [] };
  }
  const mean = (nums: number[]): number => nums.reduce((sum, value) => sum + value, 0) / nums.length;
  const segments: Record<WorkloadSegment, number> = {
    toolSchemas: mean(features.map((f) => f.toolSchemaTokensApprox)),
    systemPrompt: mean(features.map((f) => f.roleTokensApprox.system ?? 0)),
    retrievedContext: 0,
    history: mean(features.map((f) => (f.roleTokensApprox.assistant ?? 0) + (f.roleTokensApprox.tool ?? 0))),
    userTurn: mean(features.map((f) => f.roleTokensApprox.user ?? 0)),
    output: Math.max(0, options.outputTokensMean ?? 0),
  };
  // A single stable tools+system prefix across turns is the cross-turn cache signal.
  const prefixReuse = n > 1 && new Set(features.map((f) => f.stablePrefixHash)).size === 1;
  const stableSegments: WorkloadSegment[] = prefixReuse ? ["toolSchemas", "systemPrompt"] : [];
  return { name, requests: n, segments, stableSegments };
}

/** One tool as Theo sees it across a stretch of traffic: a keyed hash, never a name. */
export type ObservedTool = {
  id: string;
  /** Requests whose catalogue carried it. */
  sentRequests: number;
  /** Of those, requests whose history held a call to it. */
  calledRequests: number;
  /** Mean approximate tokens of its whole definition. */
  tokensApprox: number;
  /** Mean approximate tokens of its description fields. */
  descriptionTokensApprox: number;
};

export type ToolUseProfile = {
  /** Requests that carried a tool catalogue Theo could read per tool. */
  requests: number;
  /** Largest definitions first. */
  tools: ObservedTool[];
};

/**
 * OBSERVE, for tools — fold the per-tool blind features into which tools a
 * workload sends and which it calls. A request's history holds every call the
 * conversation has made so far, so a tool no request ever shows as called is
 * one the workload did not use in the stretch observed. Names never appear:
 * tools are told apart by keyed hash only.
 */
export function observeToolUse(features: readonly BlindFeatures[]): ToolUseProfile {
  const byId = new Map<string, { sent: number; called: number; tokens: number; description: number }>();
  let requests = 0;
  for (const feature of features) {
    if (feature.tools === undefined || feature.tools.length === 0) continue;
    requests += 1;
    for (const tool of feature.tools) {
      const row = byId.get(tool.id) ?? { sent: 0, called: 0, tokens: 0, description: 0 };
      row.sent += 1;
      if (tool.called) row.called += 1;
      row.tokens += tool.tokensApprox;
      row.description += tool.descriptionTokensApprox;
      byId.set(tool.id, row);
    }
  }
  const tools = [...byId.entries()].map(([id, row]): ObservedTool => ({
    id,
    sentRequests: row.sent,
    calledRequests: row.called,
    tokensApprox: Math.round(row.tokens / row.sent),
    descriptionTokensApprox: Math.round(row.description / row.sent),
  })).sort((a, b) => b.tokensApprox - a.tokensApprox || a.id.localeCompare(b.id));
  return { requests, tools };
}

/** How many requests a tool must have been sent in, uncalled, before Theo calls it unused. */
export const UNUSED_TOOL_MINIMUM_REQUESTS = 20;

/**
 * The tools a workload sends and never calls, over enough requests to say so.
 * A tool called even once is in use; a tool seen in too few requests is not
 * yet known either way.
 */
export function unusedTools(profile: ToolUseProfile, minimumRequests = UNUSED_TOOL_MINIMUM_REQUESTS): ObservedTool[] {
  return profile.tools.filter((tool) => tool.calledRequests === 0 && tool.sentRequests >= minimumRequests);
}

const TOOL_TRIM_LEVER = "tool-schema-description-trim";

/** The trim Theo may propose from what he has seen: the unused tools' descriptions, by keyed hash. */
function scopedToolTrim(toolUse: ToolUseProfile): { params: { toolIds: string[] }; rationale: string } | undefined {
  const unused = unusedTools(toolUse);
  if (unused.length === 0) return undefined;
  const tokens = unused.reduce((sum, tool) => sum + tool.descriptionTokensApprox, 0);
  if (tokens <= 0) return undefined;
  return {
    params: { toolIds: unused.map((tool) => tool.id).sort() },
    rationale: `${unused.length} of ${toolUse.tools.length} tools were sent in ${toolUse.requests} requests and never called; ` +
      `their descriptions are about ${tokens} tokens of every request. The tools in use keep theirs whole.`,
  };
}

/** A fresh agent for a new customer: strict, lossless-only, nothing proven yet. */
export function createTheoMemory(
  customer: string,
  autonomy: TheoAutonomyLevel,
  at: string,
): TheoMemory {
  return {
    schemaVersion: 1,
    customer,
    autonomy,
    policy: defaultPolicy(customer, at),
    hypotheses: [],
    frontier: [],
    experiments: [],
    proposals: [],
    driftBaselines: {},
    rolledBack: [],
    log: [],
    updatedAt: at,
  };
}

/** The lossless lever ids currently in the policy (always enforced). */
function losslessLevers(policy: TheoPolicy): string[] {
  return policy.levers.filter((lever) => lever.class === "lossless").map((lever) => lever.lever);
}

/** HYPOTHESISE — rank enforceable lossy candidates, and surface frontier gaps. */
function hypothesise(
  profile: WorkloadProfile,
  price: TokenPrice,
  activeLossy: ReadonlySet<string>,
  rolledBack: ReadonlySet<string>,
  declined: ReadonlySet<string> = new Set(),
  toolUse?: ToolUseProfile,
): { hypotheses: TheoHypothesis[]; frontier: TheoFrontierOpportunity[] } {
  let contributions: LeverContribution[];
  try {
    contributions = projectSavings(profile, leversFor(profile), price).contributions;
  } catch {
    return { hypotheses: [], frontier: [] };
  }
  const ranked = [...contributions].sort((a, b) => b.sharePercent - a.sharePercent);

  const hypotheses: TheoHypothesis[] = [];
  const frontier: TheoFrontierOpportunity[] = [];
  const seen = new Set<string>();
  for (const contribution of ranked) {
    if (contribution.sharePercent <= 0) continue;
    if (ALREADY_COVERED_CONCEPTS.has(contribution.lever)) continue;
    const mapped = ENFORCEABLE_BY_CONCEPT[contribution.lever];
    if (mapped === undefined) {
      frontier.push({
        concept: contribution.lever,
        priorSharePercent: contribution.sharePercent,
        note: OPERATOR_CONFIGURED_CONCEPTS[contribution.lever]
          ?? "Opportunity with no enforceable proxy lever yet — needs new reduction code or an app-side change.",
      });
      continue;
    }
    if (mapped.class === "lossless") continue; // already active in the policy.
    if (rolledBack.has(mapped.lever)) continue; // auto-rolled-back after drift; don't re-propose
    if (declined.has(mapped.lever)) continue; // the customer said no; don't pay to re-prove it
    if (activeLossy.has(mapped.lever) || seen.has(mapped.lever)) continue;
    if (mapped.lever === TOOL_TRIM_LEVER) {
      // A description can carry working rules as well as a summary, and
      // trimming every tool's was measured to cost one (sandbox, 2026-12-02:
      // with Claude Code's descriptions trimmed the agent committed a
      // credentials file in 7 of 12 runs, untrimmed in 0 of 12). So Theo only
      // ever proposes trimming the tools this workload does not call, and
      // only once he has watched enough requests to say which those are.
      const scoped = toolUse === undefined ? undefined : scopedToolTrim(toolUse);
      if (scoped === undefined) continue;
      seen.add(mapped.lever);
      hypotheses.push({
        lever: mapped.lever,
        class: "lossy",
        priorSharePercent: contribution.sharePercent,
        rationale: scoped.rationale,
        params: scoped.params,
      });
      continue;
    }
    seen.add(mapped.lever);
    hypotheses.push({
      lever: mapped.lever,
      class: "lossy",
      priorSharePercent: contribution.sharePercent,
      rationale: contribution.evidence.claim,
    });
  }
  return { hypotheses, frontier };
}

function proposalMessage(proof: TheoProof): string {
  const drop = Math.abs(proof.qualityDeltaPercent);
  return `${proof.lever}: proven to save ~${proof.savingPercent.toFixed(1)}% on your traffic, ` +
    `measured quality cost ~${drop.toFixed(2)}% (grader: ${proof.grader}). Apply it?`;
}

/**
 * Run one Theo cycle: Observe -> Hypothesise -> (consume) Prove -> Decide -> Report.
 * Pure: returns a new memory, the actions taken, and a human-readable report.
 * `now` is the caller's clock; `input.proofs` are gate results the caller obtained.
 */
export function runTheoCycle(
  memory: TheoMemory,
  input: {
    observation: TheoObservation;
    proofs?: readonly TheoProof[];
    /**
     * True when nothing can be proven by replay here (no capture, no provider
     * key). Theo then offers a live trial for the candidates that may run on
     * one, and the customer decides. He never starts a trial himself.
     */
    offerTrials?: boolean;
  },
  now: string,
): TheoCycleResult {
  const { observation } = input;
  const proofs = input.proofs ?? [];
  const autonomy = memory.autonomy;
  const actions: TheoAction[] = [];

  let policy = memory.policy;
  const experiments = [...memory.experiments];
  const proposals = [...memory.proposals];
  const driftBaselines = { ...(memory.driftBaselines ?? {}) };
  const rolledBack = [...(memory.rolledBack ?? [])];
  const declined = new Set(memory.declined ?? []);

  // OBSERVE
  const profile = observation.profile;

  // MONITOR — auto-rollback on behavioural drift. If the retry rate OR the
  // failure rate has risen materially since an applied lossy lever was proven,
  // that is a quality regression after rollout (users re-running, or more
  // provider errors): roll the lever back and don't re-propose it. This is the
  // "never degrade" guarantee holding AFTER rollout, not just at the gate.
  const retryRate = observation.retryRate;
  const failureRate = observation.failureRate;
  if (retryRate !== undefined || failureRate !== undefined) {
    const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
    for (const lever of policy.levers) {
      if (lever.class !== "lossy" || lever.gate === undefined) continue;
      const baseline = driftBaselines[lever.lever];
      if (baseline === undefined) continue;
      const retryRose = retryRate !== undefined && retryRate > baseline.retryRate + DRIFT_RISE_THRESHOLD;
      const failRose = failureRate !== undefined && failureRate > (baseline.failureRate ?? 0) + DRIFT_RISE_THRESHOLD;
      if (!retryRose && !failRose) continue;
      const reason = retryRose
        ? `retry rate rose ${pct(baseline.retryRate)} → ${pct(retryRate!)}`
        : `failure rate rose ${pct(baseline.failureRate ?? 0)} → ${pct(failureRate!)}`;
      policy = {
        ...policy,
        levers: policy.levers.filter((other) => other.lever !== lever.lever),
        version: policy.version + 1,
        updatedAt: now,
      };
      delete driftBaselines[lever.lever];
      if (!rolledBack.includes(lever.lever)) rolledBack.push(lever.lever);
      experiments.push({ lever: lever.lever, ranAt: now, passed: false, note: `rolled back: ${reason}` });
      actions.push({ kind: "rolled-back", lever: lever.lever, reason });
    }
  }

  // RESTORE — a trimmed tool the workload has started calling gets its
  // description back. The trim was proven for tools that went unused; one that
  // is now in use is outside what was proven, and its description may be what
  // tells the model how to use it safely. Narrowing the list only moves the
  // request closer to what the customer sent, so it needs no new proof.
  if (observation.toolUse !== undefined) {
    const inUse = new Set(observation.toolUse.tools.filter((tool) => tool.calledRequests > 0).map((tool) => tool.id));
    for (const lever of policy.levers) {
      if (lever.lever !== TOOL_TRIM_LEVER || !Array.isArray(lever.params?.toolIds)) continue;
      const listed = lever.params.toolIds.filter((id): id is string => typeof id === "string");
      const remaining = listed.filter((id) => !inUse.has(id));
      if (remaining.length === listed.length) continue;
      policy = {
        ...policy,
        levers: policy.levers.map((other) => other === lever ? { ...lever, params: { ...lever.params, toolIds: remaining } } : other),
        version: policy.version + 1,
        updatedAt: now,
      };
      actions.push({ kind: "tools-restored", lever: lever.lever, restored: listed.length - remaining.length, remaining: remaining.length });
    }
  }

  // JUDGE — a live trial that has covered its requests is decided on what the
  // ledger shows since it began: kept if retries and failures did not rise
  // and a saving was recorded, taken out otherwise. A kept lever carries a
  // proof whose grader says where it came from; it is enforced and watched
  // for drift like any proven lever, and it does not bill (see theo-policy).
  for (const lever of policy.levers) {
    if (!leverOnTrial(lever) || lever.trial === undefined) continue;
    const without = (): TheoPolicy => ({ ...policy, levers: policy.levers.filter((other) => other !== lever), version: policy.version + 1, updatedAt: now });
    if (Array.isArray(lever.params?.toolIds) && lever.params.toolIds.length === 0) {
      // Every listed tool came back into use: there is nothing left to try.
      policy = without();
      experiments.push({ lever: lever.lever, ranAt: now, passed: false, grader: LIVE_TRIAL_GRADER, note: "trial ended: every listed tool is in use again" });
      actions.push({ kind: "trial-failed", lever: lever.lever, requests: observation.trials?.[lever.lever]?.requests ?? 0, reason: "every listed tool is in use again" });
      continue;
    }
    const seen = observation.trials?.[lever.lever];
    if (seen === undefined || seen.requests < lever.trial.minimumRequests) continue; // still running
    const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
    const base = lever.trial.baseline;
    const retryRose = seen.retryRate > base.retryRate + DRIFT_RISE_THRESHOLD;
    const failRose = seen.failureRate > base.failureRate + DRIFT_RISE_THRESHOLD;
    const saving = seen.savingPercent ?? 0;
    if (retryRose || failRose || !(saving > 0)) {
      const reason = retryRose
        ? `retry rate rose ${pct(base.retryRate)} → ${pct(seen.retryRate)} during the trial`
        : failRose
          ? `failure rate rose ${pct(base.failureRate)} → ${pct(seen.failureRate)} during the trial`
          : "no saving was recorded during the trial";
      policy = without();
      // A trial that hurt is not offered again; one that merely saved nothing may be, if the workload changes.
      if ((retryRose || failRose) && !rolledBack.includes(lever.lever)) rolledBack.push(lever.lever);
      experiments.push({ lever: lever.lever, ranAt: now, passed: false, grader: LIVE_TRIAL_GRADER, note: `trial over ${seen.requests} requests: ${reason}` });
      actions.push({ kind: "trial-failed", lever: lever.lever, requests: seen.requests, reason });
      continue;
    }
    const { trial: _ended, ...kept } = lever;
    const proven: TheoLever = { ...kept, gate: { savingPercent: saving, qualityDeltaPercent: 0, grader: LIVE_TRIAL_GRADER, provenAt: now } };
    policy = { ...policy, levers: policy.levers.map((other) => (other === lever ? proven : other)), version: policy.version + 1, updatedAt: now };
    driftBaselines[lever.lever] = { retryRate: seen.retryRate, failureRate: seen.failureRate, at: now };
    experiments.push({
      lever: lever.lever, ranAt: now, passed: true, savingPercent: saving, qualityDeltaPercent: 0, grader: LIVE_TRIAL_GRADER,
      note: `trial over ${seen.requests} requests: retries ${pct(seen.retryRate)}, failures ${pct(seen.failureRate)}, neither up on the start`,
    });
    actions.push({ kind: "trial-passed", lever: lever.lever, requests: seen.requests, savingPercent: saving });
  }

  // HYPOTHESISE
  const activeLossy = new Set(
    policy.levers.filter((lever) => lever.class === "lossy" && (lever.gate !== undefined || leverOnTrial(lever))).map((l) => l.lever),
  );
  const { hypotheses, frontier } = hypothesise(profile, observation.price, activeLossy, new Set(rolledBack), declined, observation.toolUse);

  // Report lossless coverage (always on; it is the day-0 default).
  const lossless = losslessLevers(policy);
  if (autonomy !== "observe") actions.push({ kind: "lossless-active", levers: lossless });

  // PROVE (consume) + DECIDE
  for (const proof of proofs) {
    if (!ENFORCEABLE_LOSSY.has(proof.lever)) {
      actions.push({ kind: "proof-rejected", lever: proof.lever, reason: "not an enforceable lossy lever" });
      continue;
    }
    if (rolledBack.includes(proof.lever)) {
      actions.push({ kind: "proof-rejected", lever: proof.lever, reason: "auto-rolled-back earlier after quality drift" });
      continue;
    }
    if (declined.has(proof.lever)) {
      // Holds at every autonomy level: a customer's "no" outranks auto-apply.
      actions.push({ kind: "proof-rejected", lever: proof.lever, reason: "declined by the customer" });
      continue;
    }
    const ceiling = effectiveQualityCeiling(policy.qualityCeilingPercent);
    const withinCeiling = Math.abs(proof.qualityDeltaPercent) <= ceiling;
    const saves = proof.savingPercent > 0;
    const passed = withinCeiling && saves;
    experiments.push({
      lever: proof.lever,
      ranAt: proof.provenAt,
      passed,
      savingPercent: proof.savingPercent,
      qualityDeltaPercent: proof.qualityDeltaPercent,
      grader: proof.grader,
      ...(passed ? {} : {
        note: !saves
          ? "no saving once priced, so nothing to enable"
          : `quality drop ${Math.abs(proof.qualityDeltaPercent).toFixed(2)}% exceeds the ` +
            `${ceiling}% ceiling`,
      }),
    });
    if (!passed) {
      actions.push({
        kind: "proof-rejected",
        lever: proof.lever,
        reason: saves ? "quality drop exceeds the route ceiling" : "no verified saving",
      });
      continue;
    }
    if (autonomy === "optimise") {
      policy = publishLever(
        policy,
        {
          lever: proof.lever,
          class: "lossy",
          gate: {
            savingPercent: proof.savingPercent,
            qualityDeltaPercent: proof.qualityDeltaPercent,
            grader: proof.grader,
            provenAt: proof.provenAt,
          },
          ...(proof.params !== undefined ? { params: proof.params } : {}),
        },
        now,
      );
      actions.push({ kind: "policy-published", version: policy.version, lever: proof.lever });
      // Record the drift baselines so a later rise in either can roll it back.
      driftBaselines[proof.lever] = {
        retryRate: observation.retryRate ?? 0,
        failureRate: observation.failureRate ?? 0,
        at: now,
      };
    } else if (autonomy === "recommend" || autonomy === "test") {
      // A proof outranks an offer to try: the proven proposal replaces an open trial proposal.
      const open = proposals.findIndex((existing) => existing.lever === proof.lever);
      if (open !== -1 && proposals[open]!.trial !== undefined) proposals.splice(open, 1);
      if (!proposals.some((existing) => existing.lever === proof.lever)) {
        proposals.push({
          lever: proof.lever,
          savingPercent: proof.savingPercent,
          qualityDeltaPercent: proof.qualityDeltaPercent,
          grader: proof.grader,
          provenAt: proof.provenAt,
          message: proposalMessage(proof),
          ...(proof.params !== undefined ? { params: proof.params } : {}),
        });
        actions.push({
          kind: "proposal-opened",
          lever: proof.lever,
          savingPercent: proof.savingPercent,
          qualityDeltaPercent: proof.qualityDeltaPercent,
        });
      }
    }
    // observe: the experiment is recorded; no proposal, no publish.
  }

  // Candidates that still need a proof are the ones a proof just settled removed.
  const provenThisCycle = new Set(proofs.map((proof) => proof.lever));
  const openHypotheses = hypotheses.filter((hypothesis) => !provenThisCycle.has(hypothesis.lever));

  // OFFER A TRIAL — where nothing can be proven by replay, a candidate that
  // may run on a live trial is put to the customer as one. Theo does not start
  // it, at any autonomy level: an unproven change to live traffic is the
  // customer's decision. `observe` proposes nothing at all.
  if (input.offerTrials === true && autonomy !== "observe") {
    for (const hypothesis of openHypotheses) {
      if (hypothesis.params === undefined) continue;
      if (!leverMayRunOnTrial({ lever: hypothesis.lever, class: "lossy", params: hypothesis.params })) continue;
      if (proposals.some((existing) => existing.lever === hypothesis.lever)) continue;
      proposals.push({
        lever: hypothesis.lever,
        savingPercent: 0,
        qualityDeltaPercent: 0,
        grader: LIVE_TRIAL_GRADER,
        provenAt: now,
        params: hypothesis.params,
        trial: { minimumRequests: TRIAL_MINIMUM_REQUESTS },
        message: `${hypothesis.lever}: ${hypothesis.rationale} I cannot prove this by replay without a provider key, ` +
          `so I would prove it on your live traffic: trim those descriptions for new conversations, watch ` +
          `${TRIAL_MINIMUM_REQUESTS} requests, and keep it only if retries and failures do not rise and a saving shows. ` +
          "A trimmed tool that gets called gets its description back. Nothing it saves is billed. Start the trial?",
      });
      actions.push({ kind: "trial-proposed", lever: hypothesis.lever, minimumRequests: TRIAL_MINIMUM_REQUESTS });
    }
  }

  // Theo initiates experiments from `test` upward: emit the next levers to prove.
  if ((autonomy === "test" || autonomy === "optimise") && openHypotheses.length > 0) {
    actions.push({ kind: "gate-requested", levers: openHypotheses.slice(0, 3).map((h) => h.lever) });
  }

  const nextMemory: TheoMemory = {
    ...memory,
    policy,
    profile,
    hypotheses: openHypotheses,
    frontier,
    experiments,
    proposals,
    driftBaselines,
    rolledBack,
    log: [
      ...memory.log,
      {
        at: now,
        autonomy,
        observed: `${profile.name}: ${profile.requests} req, ${Math.round(sumSegments(profile))} tok/req`,
        actions: actions.length,
      },
    ],
    updatedAt: now,
  };

  return { memory: nextMemory, actions, report: renderTheoReport(nextMemory, observation, actions) };
}

export type TheoProposalDecision =
  | { ok: true; memory: TheoMemory; message: string }
  | { ok: false; reason: string };

function openProposalList(memory: TheoMemory): string {
  return memory.proposals.length === 0
    ? "There are no open proposals."
    : `Open proposals: ${memory.proposals.map((proposal) => proposal.lever).join(", ")}.`;
}

/**
 * The customer accepts an open proposal: the lever is published into the policy
 * carrying the proof it was proposed with, and its drift baselines are recorded
 * so a later rise rolls it back. Pure — returns a new memory.
 *
 * Acceptance re-checks the proof against the CURRENT ceiling (it may have been
 * tightened since the proposal opened) and refuses a lever that was rolled back
 * after drift, so accepting can never enable something the gate would not.
 */
export function acceptProposal(
  memory: TheoMemory,
  lever: string,
  rates: { retryRate?: number; failureRate?: number },
  now: string,
): TheoProposalDecision {
  const proposal = memory.proposals.find((candidate) => candidate.lever === lever);
  if (proposal === undefined) {
    return { ok: false, reason: `No open proposal for '${lever}'. ${openProposalList(memory)}` };
  }
  if (!ENFORCEABLE_LOSSY.has(lever)) {
    return { ok: false, reason: `'${lever}' is not a lever Theo can enforce.` };
  }
  if ((memory.rolledBack ?? []).includes(lever)) {
    return { ok: false, reason: `'${lever}' was rolled back after quality drift and cannot be re-applied.` };
  }
  if (proposal.trial !== undefined) {
    // Agreeing to a trial: the lever goes live unproven, marked as on trial,
    // with the drift signals as they stand now to judge it against.
    const onTrial: TheoLever = {
      lever,
      class: "lossy",
      ...(proposal.params !== undefined ? { params: proposal.params } : {}),
      trial: {
        startedAt: now,
        minimumRequests: proposal.trial.minimumRequests,
        baseline: { retryRate: rates.retryRate ?? 0, failureRate: rates.failureRate ?? 0 },
      },
    };
    if (!leverMayRunOnTrial(onTrial)) return { ok: false, reason: `'${lever}' cannot be run on a live trial.` };
    return {
      ok: true,
      memory: {
        ...memory,
        policy: publishLever(memory.policy, onTrial, now),
        proposals: memory.proposals.filter((candidate) => candidate.lever !== lever),
        hypotheses: memory.hypotheses.filter((hypothesis) => hypothesis.lever !== lever),
        updatedAt: now,
      },
      message: `${lever} is on trial for new conversations. Theo judges it after ${proposal.trial.minimumRequests} requests ` +
        "and keeps it only if retries and failures have not risen and a saving shows. Nothing it saves is billed.",
    };
  }
  const ceiling = effectiveQualityCeiling(memory.policy.qualityCeilingPercent);
  const drop = Math.abs(proposal.qualityDeltaPercent);
  if (!Number.isFinite(drop) || drop > ceiling) {
    return {
      ok: false,
      reason: `'${lever}' measured a ${drop.toFixed(2)}% quality drop, above the current ${ceiling}% ceiling.`,
    };
  }
  if (!(proposal.savingPercent > 0)) {
    return { ok: false, reason: `'${lever}' has no verified saving to enable.` };
  }
  const policy = publishLever(
    memory.policy,
    {
      lever,
      class: "lossy",
      gate: {
        savingPercent: proposal.savingPercent,
        qualityDeltaPercent: proposal.qualityDeltaPercent,
        grader: proposal.grader,
        provenAt: proposal.provenAt,
      },
      ...(proposal.params !== undefined ? { params: proposal.params } : {}),
    },
    now,
  );
  return {
    ok: true,
    memory: {
      ...memory,
      policy,
      proposals: memory.proposals.filter((candidate) => candidate.lever !== lever),
      hypotheses: memory.hypotheses.filter((hypothesis) => hypothesis.lever !== lever),
      driftBaselines: {
        ...(memory.driftBaselines ?? {}),
        [lever]: { retryRate: rates.retryRate ?? 0, failureRate: rates.failureRate ?? 0, at: now },
      },
      declined: (memory.declined ?? []).filter((other) => other !== lever),
      updatedAt: now,
    },
    message: `${lever} accepted — policy version ${policy.version}. Theo rolls it back if retries or failures rise.`,
  };
}

/**
 * The customer turns an open proposal down: it is closed and the lever is
 * remembered as declined, so Theo neither re-proves nor re-proposes it. Pure.
 */
export function rejectProposal(memory: TheoMemory, lever: string, now: string): TheoProposalDecision {
  if (!memory.proposals.some((candidate) => candidate.lever === lever)) {
    return { ok: false, reason: `No open proposal for '${lever}'. ${openProposalList(memory)}` };
  }
  const declined = memory.declined ?? [];
  return {
    ok: true,
    memory: {
      ...memory,
      proposals: memory.proposals.filter((candidate) => candidate.lever !== lever),
      hypotheses: memory.hypotheses.filter((hypothesis) => hypothesis.lever !== lever),
      declined: declined.includes(lever) ? declined : [...declined, lever],
      updatedAt: now,
    },
    message: `${lever} declined — Theo will not propose it again unless you ask him to reconsider.`,
  };
}

/** Undo a decline: Theo may prove and propose the lever again. Pure. */
export function reconsiderLever(memory: TheoMemory, lever: string, now: string): TheoProposalDecision {
  if (!(memory.declined ?? []).includes(lever)) {
    return { ok: false, reason: `'${lever}' is not on the declined list.` };
  }
  return {
    ok: true,
    memory: {
      ...memory,
      declined: (memory.declined ?? []).filter((other) => other !== lever),
      updatedAt: now,
    },
    message: `${lever} is back in play — Theo will prove it again on the next gate run.`,
  };
}

function sumSegments(profile: WorkloadProfile): number {
  return Object.values(profile.segments).reduce((sum, value) => sum + value, 0);
}

/** A short, honest status line set for the customer — no unproven numbers. */
export function renderTheoReport(
  memory: TheoMemory,
  observation: TheoObservation,
  actions: readonly TheoAction[],
): string {
  const coverage = policyCoverage(memory.policy);
  const published = actions.filter((a) => a.kind === "policy-published").length;
  const proposed = memory.proposals.length;
  const lines: string[] = [];
  lines.push(`Theo — ${memory.customer} (autonomy: ${memory.autonomy})`);
  lines.push(
    `OBSERVE: ${observation.profile.name}, ${observation.profile.requests} requests, ` +
    `${Math.round(sumSegments(observation.profile))} tok/req (from blind features only).`,
  );
  lines.push(
    `ACTIVE: ${coverage.activeCount}/${coverage.enforceableCount} enforceable levers ` +
    `(${coverage.activeCoveragePercent.toFixed(0)}%), lossless on by default.`,
  );
  if (observation.toolUse !== undefined && observation.toolUse.requests > 0) {
    const use = observation.toolUse;
    const called = use.tools.filter((tool) => tool.calledRequests > 0).length;
    const unused = unusedTools(use);
    const unusedTokens = unused.reduce((sum, tool) => sum + tool.tokensApprox, 0);
    lines.push(
      `TOOLS: ${use.tools.length} sent, ${called} called over ${use.requests} requests` +
      (unused.length > 0
        ? `; ${unused.length} never called, about ${unusedTokens} tokens of every request.`
        : use.requests < UNUSED_TOOL_MINIMUM_REQUESTS
          ? `; too few requests yet to say which go unused (${UNUSED_TOOL_MINIMUM_REQUESTS} needed).`
          : "; none goes unused."),
    );
  }
  const restoredNow = actions.filter((a) => a.kind === "tools-restored").reduce((sum, a) => sum + (a.kind === "tools-restored" ? a.restored : 0), 0);
  if (restoredNow > 0) lines.push(`RESTORED: ${restoredNow} tool description(s) put back, because the workload started calling those tools.`);
  if (memory.hypotheses.length > 0) {
    lines.push(`QUEUE: ${memory.hypotheses.length} lossy candidate(s) ranked to prove (priors, not claims).`);
  }
  if (memory.frontier.length > 0) {
    lines.push(`FRONTIER: ${memory.frontier.length} opportunity(ies) needing new code — reported, not touched.`);
  }
  if (published > 0) lines.push(`APPLIED: ${published} proven lever(s) published to the policy this cycle.`);
  const rolledBackNow = actions.filter((a) => a.kind === "rolled-back").length;
  if (rolledBackNow > 0) lines.push(`ROLLED BACK: ${rolledBackNow} lever(s) reverted after a rise in retries or failures (quality drift).`);
  const trialOffers = memory.proposals.filter((proposal) => proposal.trial !== undefined).length;
  if (proposed - trialOffers > 0) lines.push(`PROPOSED: ${proposed - trialOffers} proven lever(s) awaiting your approval.`);
  if (trialOffers > 0) lines.push(`TRIAL OFFERED: ${trialOffers} lever(s) I can only prove on live traffic, awaiting your go-ahead.`);
  for (const lever of memory.policy.levers) {
    if (!leverOnTrial(lever) || lever.trial === undefined) continue;
    const seen = observation.trials?.[lever.lever]?.requests ?? 0;
    lines.push(`ON TRIAL: ${lever.lever}, ${Math.min(seen, lever.trial.minimumRequests)} of ${lever.trial.minimumRequests} requests watched.`);
  }
  for (const action of actions) {
    if (action.kind === "trial-passed") lines.push(`TRIAL PASSED: ${action.lever} kept after ${action.requests} requests, about ${action.savingPercent.toFixed(1)}% saved, retries and failures not up. Not billed.`);
    if (action.kind === "trial-failed") lines.push(`TRIAL ENDED: ${action.lever} taken out after ${action.requests} requests (${action.reason}).`);
  }
  if (observation.realisedSavingsUsd !== undefined) {
    lines.push(`LEDGER: $${observation.realisedSavingsUsd.toFixed(2)} verified savings recorded so far.`);
  }
  lines.push("Theo never enables a saving he has not proven on your own traffic within your quality ceiling.");
  return lines.join("\n");
}
