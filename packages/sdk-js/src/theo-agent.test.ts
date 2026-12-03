import { describe, expect, it } from "vitest";
import { WORKLOAD_ARCHETYPES } from "../../core/dist/src/savings-model.js";
import type { TokenPrice } from "../../core/dist/src/cost.js";
import { blindToolId, extractBlindFeatures } from "./blind-features.js";
import { policyGateVerdicts, policyToReductionConfig } from "./theo-policy.js";
import {
  DRIFT_WINDOW_EVENTS,
  acceptProposal,
  createTheoMemory,
  observeToolUse,
  observeWorkload,
  unusedTools,
  recentDriftRates,
  reconsiderLever,
  rejectProposal,
  runTheoCycle,
  type TheoMemory,
  type TheoObservation,
  type TheoProof,
  type ToolUseProfile,
} from "./theo-agent.js";

const AT = "2026-11-09T00:00:00.000Z";
const LATER = "2026-11-09T01:00:00.000Z";

// Catalogued Claude Sonnet 5.5 rate, with cache rates so caching can be priced.
const PRICE: TokenPrice = {
  inputPerMillion: 2,
  outputPerMillion: 10,
  cachedInputPerMillion: 0.2,
  cacheWriteInputPerMillion: 2.5,
};

const PROFILE = WORKLOAD_ARCHETYPES.toolHeavyAgent!;
const OBS: TheoObservation = { profile: PROFILE, price: PRICE };

/** What Theo has seen of the tools: two in use, two sent in every request and never called. */
const TOOL_USE: ToolUseProfile = {
  requests: 40,
  tools: [
    { id: "id-subagent", sentRequests: 40, calledRequests: 0, tokensApprox: 2600, descriptionTokensApprox: 2000 },
    { id: "id-shell", sentRequests: 40, calledRequests: 31, tokensApprox: 3100, descriptionTokensApprox: 2600 },
    { id: "id-schedule", sentRequests: 40, calledRequests: 0, tokensApprox: 1200, descriptionTokensApprox: 800 },
    { id: "id-read", sentRequests: 40, calledRequests: 12, tokensApprox: 700, descriptionTokensApprox: 400 },
  ],
};

/** A proof the caller obtained from the replay gate for an enforceable lossy lever. */
function proof(overrides: Partial<TheoProof> = {}): TheoProof {
  return {
    lever: "tool-schema-description-trim",
    savingPercent: 30,
    qualityDeltaPercent: -0.5,
    grader: "tool-selection",
    provenAt: LATER,
    ...overrides,
  };
}

describe("Theo agent — memory and observe", () => {
  it("a new agent is strict, lossless-only, with the chosen autonomy", () => {
    const m = createTheoMemory("acme", "recommend", AT);
    expect(m.autonomy).toBe("recommend");
    expect(m.policy.qualityCeilingPercent).toBe(2);
    expect(m.policy.levers.every((l) => l.class === "lossless")).toBe(true);
    expect(m.proposals).toEqual([]);
    expect(m.experiments).toEqual([]);
  });

  it("observeWorkload learns shape from blind features only, including a stable prefix", () => {
    const tools = [{ type: "function", function: { name: "read_file", description: "Read a file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
    const system = "You are a precise senior engineer. Read before you edit.";
    const requests = [0, 1, 2].map((turn) => ({
      model: "claude-sonnet-5-5",
      system,
      tools,
      messages: [{ role: "user", content: `Step ${turn}: continue.` }],
    }));
    const features = requests.map((r) => extractBlindFeatures(r, { hmacKey: "test-key" }));
    const profile = observeWorkload(features, { name: "coding-agent", outputTokensMean: 420 });
    expect(profile.requests).toBe(3);
    expect(profile.segments.toolSchemas).toBeGreaterThan(0);
    expect(profile.segments.output).toBe(420);
    // tools + system are identical across turns -> a cacheable prefix.
    expect(profile.stableSegments).toContain("toolSchemas");
    expect(profile.stableSegments).toContain("systemPrompt");
  });

  it("observeToolUse finds the tools a workload sends and never calls, by keyed hash", () => {
    const key = "deployment-key";
    const tools = [
      { name: "shell", description: "Run a command. ".repeat(40), input_schema: { type: "object" } },
      { name: "read", description: "Read a file.", input_schema: { type: "object" } },
      { name: "subagent", description: "Start another agent. ".repeat(60), input_schema: { type: "object" } },
    ];
    // A conversation that grows turn by turn and only ever calls `shell`, then `read`.
    const turn = (calls: string[]): unknown => ({
      model: "claude-haiku-4-5",
      tools,
      messages: [
        { role: "user", content: "Fix it." },
        ...calls.flatMap((name, index) => [
          { role: "assistant", content: [{ type: "tool_use", id: `t${index}`, name, input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: `t${index}`, content: "ok" }] },
        ]),
      ],
    });
    const features = [turn([]), turn(["shell"]), turn(["shell", "read"]), turn(["shell", "read", "shell"])]
      .map((request) => extractBlindFeatures(request, { hmacKey: key }));
    const profile = observeToolUse(features);
    expect(profile.requests).toBe(4);
    expect(profile.tools.map((tool) => tool.id)).toEqual([blindToolId("subagent", key), blindToolId("shell", key), blindToolId("read", key)]); // largest first
    const subagent = profile.tools[0]!;
    expect(subagent).toMatchObject({ sentRequests: 4, calledRequests: 0 });
    expect(profile.tools[1]).toMatchObject({ sentRequests: 4, calledRequests: 3 });
    expect(profile.tools[2]).toMatchObject({ sentRequests: 4, calledRequests: 2 });

    // Unused means sent and never called over enough requests: four is not enough by default.
    expect(unusedTools(profile)).toEqual([]);
    expect(unusedTools(profile, 4)).toEqual([subagent]);
    expect(JSON.stringify(profile)).not.toContain("subagent");
    // Records written before tools were observed carry no per-tool data and count for nothing.
    const older = features.map(({ tools: _tools, ...rest }) => rest);
    expect(observeToolUse(older)).toEqual({ requests: 0, tools: [] });
  });

  it("observeWorkload on no traffic is a safe empty profile", () => {
    const profile = observeWorkload([]);
    expect(profile.requests).toBe(1);
    expect(profile.segments.toolSchemas).toBe(0);
    expect(profile.stableSegments).toEqual([]);
  });
});

describe("Theo agent — the tool-description trim follows what the workload uses", () => {
  const trim = (memory: TheoMemory) => memory.hypotheses.find((h) => h.lever === "tool-schema-description-trim");

  it("proposes trimming only the tools seen unused, by keyed hash, and says so", () => {
    const { memory, report } = runTheoCycle(createTheoMemory("acme", "test", AT), { observation: { ...OBS, toolUse: TOOL_USE } }, LATER);
    expect(trim(memory)?.params).toEqual({ toolIds: ["id-schedule", "id-subagent"] });
    expect(trim(memory)?.rationale).toContain("2 of 4 tools were sent in 40 requests and never called");
    expect(report).toContain("TOOLS: 4 sent, 2 called over 40 requests; 2 never called, about 3800 tokens of every request.");
  });

  it("proposes nothing while too few requests have been seen, or when every tool is in use", () => {
    const few: ToolUseProfile = { requests: 5, tools: TOOL_USE.tools.map((tool) => ({ ...tool, sentRequests: 5, calledRequests: Math.min(tool.calledRequests, 5) })) };
    const early = runTheoCycle(createTheoMemory("acme", "test", AT), { observation: { ...OBS, toolUse: few } }, LATER);
    expect(trim(early.memory)).toBeUndefined();
    expect(early.report).toContain("too few requests yet to say which go unused");
    const allUsed: ToolUseProfile = { requests: 40, tools: TOOL_USE.tools.map((tool) => ({ ...tool, calledRequests: Math.max(tool.calledRequests, 1) })) };
    const busy = runTheoCycle(createTheoMemory("acme", "test", AT), { observation: { ...OBS, toolUse: allUsed } }, LATER);
    expect(trim(busy.memory)).toBeUndefined();
    expect(busy.report).toContain("none goes unused");
  });

  it("publishes a proven trim with exactly the tools the proof covered", () => {
    const params = { toolIds: ["id-schedule", "id-subagent"] };
    const applied = runTheoCycle(createTheoMemory("acme", "optimise", AT), { observation: { ...OBS, toolUse: TOOL_USE }, proofs: [proof({ params })] }, LATER);
    expect(applied.memory.policy.levers.find((lever) => lever.lever === "tool-schema-description-trim")?.params).toEqual(params);
    expect(policyToReductionConfig(applied.memory.policy).toolSchemas).toEqual({ descriptions: "truncate", onlyToolIds: params.toolIds });

    // Under `recommend` the proposal carries the list, and accepting it publishes the same list.
    const proposed = runTheoCycle(createTheoMemory("acme", "recommend", AT), { observation: { ...OBS, toolUse: TOOL_USE }, proofs: [proof({ params })] }, LATER);
    expect(proposed.memory.proposals[0]?.params).toEqual(params);
    const accepted = acceptProposal(proposed.memory, "tool-schema-description-trim", {}, LATER);
    expect(accepted.ok && accepted.memory.policy.levers.find((lever) => lever.lever === "tool-schema-description-trim")?.params).toEqual(params);
  });

  it("gives a tool its description back as soon as the workload calls it", () => {
    const params = { toolIds: ["id-schedule", "id-subagent"] };
    const applied = runTheoCycle(createTheoMemory("acme", "optimise", AT), { observation: { ...OBS, toolUse: TOOL_USE }, proofs: [proof({ params })] }, LATER).memory;
    // Later traffic calls the subagent tool once.
    const nowUsed: ToolUseProfile = { requests: 60, tools: TOOL_USE.tools.map((tool) => (tool.id === "id-subagent" ? { ...tool, sentRequests: 60, calledRequests: 1 } : { ...tool, sentRequests: 60 })) };
    const next = runTheoCycle(applied, { observation: { ...OBS, toolUse: nowUsed } }, "2026-11-09T02:00:00.000Z");
    const lever = next.memory.policy.levers.find((entry) => entry.lever === "tool-schema-description-trim")!;
    expect(lever.params).toEqual({ toolIds: ["id-schedule"] });
    expect(lever.gate).toBeDefined(); // still the proven lever, covering less
    expect(next.memory.policy.version).toBe(applied.policy.version + 1);
    expect(next.actions).toContainEqual({ kind: "tools-restored", lever: "tool-schema-description-trim", restored: 1, remaining: 1 });
    expect(next.report).toContain("RESTORED: 1 tool description(s) put back");
    // Nothing changes while the listed tools stay unused.
    const quiet = runTheoCycle(next.memory, { observation: { ...OBS, toolUse: nowUsed } }, "2026-11-09T03:00:00.000Z");
    expect(quiet.memory.policy.version).toBe(next.memory.policy.version);
  });
});

describe("Theo agent — proving on live traffic when nothing can be replayed", () => {
  const LEVER = "tool-schema-description-trim";
  const WATCHED = { ...OBS, toolUse: TOOL_USE, retryRate: 0.02, failureRate: 0.01 };
  const offered = (autonomy: "observe" | "recommend" | "test" | "optimise" = "recommend") =>
    runTheoCycle(createTheoMemory("acme", autonomy, AT), { observation: WATCHED, offerTrials: true }, LATER);
  const started = (): TheoMemory => {
    const decision = acceptProposal(offered().memory, LEVER, { retryRate: 0.02, failureRate: 0.01 }, LATER);
    if (!decision.ok) throw new Error(decision.reason);
    return decision.memory;
  };
  const during = (memory: TheoMemory, trial: { requests: number; retryRate: number; failureRate: number; savingPercent?: number }) =>
    runTheoCycle(memory, { observation: { ...WATCHED, trials: { [LEVER]: trial } }, offerTrials: true }, "2026-11-09T05:00:00.000Z");
  const trimOf = (memory: TheoMemory) => memory.policy.levers.find((lever) => lever.lever === LEVER);

  it("offers a trial of the scoped trim and starts nothing himself, at any autonomy level", () => {
    for (const autonomy of ["recommend", "test", "optimise"] as const) {
      const { memory, actions, report } = offered(autonomy);
      expect(memory.proposals).toHaveLength(1);
      expect(memory.proposals[0]).toMatchObject({ lever: LEVER, grader: "live-trial", savingPercent: 0, trial: { minimumRequests: 50 }, params: { toolIds: ["id-schedule", "id-subagent"] } });
      expect(memory.proposals[0]!.message).toContain("I cannot prove this by replay without a provider key");
      expect(actions).toContainEqual({ kind: "trial-proposed", lever: LEVER, minimumRequests: 50 });
      expect(report).toContain("TRIAL OFFERED: 1 lever(s) I can only prove on live traffic");
      // Nothing is enforced until the customer says yes.
      expect(trimOf(memory)).toBeUndefined();
      expect(policyToReductionConfig(memory.policy).toolSchemas).toBe(true);
    }
    expect(offered("observe").memory.proposals).toEqual([]);
    // Where replay is possible no trial is offered, and a generic lossy lever is never offered one.
    const replayable = runTheoCycle(createTheoMemory("acme", "recommend", AT), { observation: WATCHED }, LATER);
    expect(replayable.memory.proposals).toEqual([]);
    expect(offered().memory.proposals.map((proposal) => proposal.lever)).toEqual([LEVER]);
  });

  it("accepting starts the trial: the trim is enforced, marked as on trial, and nothing it saves can bill", () => {
    const memory = started();
    expect(trimOf(memory)).toEqual({
      lever: LEVER, class: "lossy", params: { toolIds: ["id-schedule", "id-subagent"] },
      trial: { startedAt: LATER, minimumRequests: 50, baseline: { retryRate: 0.02, failureRate: 0.01 } },
    });
    expect(policyToReductionConfig(memory.policy).toolSchemas).toEqual({ descriptions: "truncate", onlyToolIds: ["id-schedule", "id-subagent"] });
    expect(policyGateVerdicts(memory.policy)).toEqual({});
    expect(memory.proposals).toEqual([]);
    // While it runs he neither re-proposes it nor judges it early.
    const early = during(memory, { requests: 20, retryRate: 0.5, failureRate: 0.5, savingPercent: 9 });
    expect(trimOf(early.memory)?.trial).toBeDefined();
    expect(early.memory.proposals).toEqual([]);
    expect(early.report).toContain(`ON TRIAL: ${LEVER}, 20 of 50 requests watched.`);
  });

  it("keeps the lever when retries and failures did not rise and a saving shows, and still does not bill it", () => {
    const { memory, actions, report } = during(started(), { requests: 64, retryRate: 0.03, failureRate: 0.01, savingPercent: 11.4 });
    const lever = trimOf(memory)!;
    expect(lever.trial).toBeUndefined();
    expect(lever.gate).toEqual({ savingPercent: 11.4, qualityDeltaPercent: 0, grader: "live-trial", provenAt: "2026-11-09T05:00:00.000Z" });
    expect(lever.params).toEqual({ toolIds: ["id-schedule", "id-subagent"] });
    expect(policyToReductionConfig(memory.policy).toolSchemas).toEqual({ descriptions: "truncate", onlyToolIds: ["id-schedule", "id-subagent"] });
    expect(policyGateVerdicts(memory.policy)).toEqual({}); // enforced, never billed
    expect(actions).toContainEqual({ kind: "trial-passed", lever: LEVER, requests: 64, savingPercent: 11.4 });
    expect(report).toContain(`TRIAL PASSED: ${LEVER} kept after 64 requests, about 11.4% saved`);
    // From here it is watched for drift like any proven lever, and rolled back if drift appears.
    expect(memory.driftBaselines[LEVER]).toMatchObject({ retryRate: 0.03, failureRate: 0.01 });
    const later = runTheoCycle(memory, { observation: { ...WATCHED, retryRate: 0.2 } }, "2026-11-09T09:00:00.000Z");
    expect(trimOf(later.memory)).toBeUndefined();
    expect(later.actions.some((action) => action.kind === "rolled-back")).toBe(true);
  });

  it("takes the lever out when retries or failures rose, and does not offer it again", () => {
    for (const trial of [{ requests: 50, retryRate: 0.09, failureRate: 0.01, savingPercent: 12 }, { requests: 50, retryRate: 0.02, failureRate: 0.08, savingPercent: 12 }]) {
      const { memory, actions, report } = during(started(), trial);
      expect(trimOf(memory)).toBeUndefined();
      expect(policyToReductionConfig(memory.policy).toolSchemas).toBe(true);
      expect(actions.find((action) => action.kind === "trial-failed")).toMatchObject({ lever: LEVER, requests: 50 });
      expect(report).toContain(`TRIAL ENDED: ${LEVER} taken out after 50 requests`);
      expect(memory.rolledBack).toContain(LEVER);
      expect(memory.proposals).toEqual([]);
    }
  });

  it("takes the lever out when the trial showed no saving, without holding that against it", () => {
    const { memory, actions } = during(started(), { requests: 80, retryRate: 0.02, failureRate: 0.01 });
    expect(trimOf(memory)).toBeUndefined();
    expect(actions.find((action) => action.kind === "trial-failed")).toMatchObject({ reason: "no saving was recorded during the trial" });
    expect(memory.rolledBack).not.toContain(LEVER);
  });

  it("restores a tool that gets called during the trial and carries on with the rest", () => {
    const nowUsed: ToolUseProfile = { requests: 70, tools: TOOL_USE.tools.map((tool) => (tool.id === "id-subagent" ? { ...tool, calledRequests: 2 } : tool)) };
    const next = runTheoCycle(started(), { observation: { ...WATCHED, toolUse: nowUsed, trials: { [LEVER]: { requests: 30, retryRate: 0.02, failureRate: 0.01, savingPercent: 6 } } }, offerTrials: true }, "2026-11-09T05:00:00.000Z");
    expect(trimOf(next.memory)).toMatchObject({ params: { toolIds: ["id-schedule"] }, trial: { minimumRequests: 50 } });
    // If every listed tool comes back into use there is nothing left to try.
    const allUsed: ToolUseProfile = { requests: 90, tools: TOOL_USE.tools.map((tool) => ({ ...tool, calledRequests: Math.max(1, tool.calledRequests) })) };
    const ended = runTheoCycle(next.memory, { observation: { ...WATCHED, toolUse: allUsed }, offerTrials: true }, "2026-11-09T06:00:00.000Z");
    expect(trimOf(ended.memory)).toBeUndefined();
    expect(ended.actions.find((action) => action.kind === "trial-failed")).toMatchObject({ reason: "every listed tool is in use again" });
  });

  it("a proof from the replay gate replaces an open trial offer", () => {
    const params = { toolIds: ["id-schedule", "id-subagent"] };
    const proven = runTheoCycle(offered().memory, { observation: WATCHED, proofs: [proof({ params })], offerTrials: true }, "2026-11-09T05:00:00.000Z");
    expect(proven.memory.proposals).toHaveLength(1);
    expect(proven.memory.proposals[0]!.trial).toBeUndefined();
    expect(proven.memory.proposals[0]!.savingPercent).toBe(30);
  });
});

describe("Theo agent — hypothesise and the frontier", () => {
  it("ranks enforceable lossy candidates and reports non-enforceable opportunities as frontier", () => {
    const m = createTheoMemory("acme", "recommend", AT);
    // The trim is proposed only with tool-use observations behind it (see the tool-use tests below).
    expect(runTheoCycle(m, { observation: OBS }, LATER).memory.hypotheses.map((h) => h.lever)).not.toContain("tool-schema-description-trim");
    const { memory } = runTheoCycle(m, { observation: { ...OBS, toolUse: TOOL_USE } }, LATER);
    const candidateIds = memory.hypotheses.map((h) => h.lever);
    expect(candidateIds).toContain("tool-schema-description-trim");
    expect(memory.hypotheses.every((h) => h.class === "lossy")).toBe(true);
    // unused-tool-removal stays on the frontier — Theo is content-blind and
    // cannot name the tools — but now it carries the operator step to enable the
    // enforceable lever, not "needs new code".
    const frontierConcepts = memory.frontier.map((f) => f.concept);
    expect(frontierConcepts.length).toBeGreaterThan(0);
    expect(candidateIds).not.toContain("unused-tool-removal");
    const unusedTool = memory.frontier.find((f) => f.concept === "unused-tool-removal");
    expect(unusedTool).toBeDefined();
    expect(unusedTool!.note).toContain("enable it with the tool names");
    expect(unusedTool!.note).not.toContain("needs new reduction code");
  });

  it("does not change the policy when it only observes and hypothesises", () => {
    const m = createTheoMemory("acme", "recommend", AT);
    const { memory } = runTheoCycle(m, { observation: OBS }, LATER);
    expect(memory.policy.version).toBe(m.policy.version);
    expect(memory.proposals).toEqual([]);
  });
});

describe("Theo agent — the autonomy ladder gates what a proof does", () => {
  it("recommend: a passing proof becomes a PROPOSAL, not a policy change", () => {
    const m = createTheoMemory("acme", "recommend", AT);
    const { memory, actions } = runTheoCycle(m, { observation: OBS, proofs: [proof()] }, LATER);
    expect(memory.policy.version).toBe(m.policy.version); // not published
    expect(memory.proposals.map((p) => p.lever)).toContain("tool-schema-description-trim");
    expect(actions.some((a) => a.kind === "proposal-opened")).toBe(true);
    expect(memory.experiments.at(-1)?.passed).toBe(true);
  });

  it("optimise: a passing proof is PUBLISHED and enforced, no proposal", () => {
    const m = createTheoMemory("acme", "optimise", AT);
    const { memory, actions } = runTheoCycle(m, { observation: OBS, proofs: [proof()] }, LATER);
    expect(memory.policy.version).toBe(m.policy.version + 1);
    expect(actions.some((a) => a.kind === "policy-published")).toBe(true);
    expect(memory.proposals).toEqual([]);
    // The enforced reducer config now trims tool-schema descriptions.
    expect(typeof policyToReductionConfig(memory.policy).toolSchemas).toBe("object");
  });

  it("observe: a passing proof is logged but never proposed or published", () => {
    const m = createTheoMemory("acme", "observe", AT);
    const { memory, actions } = runTheoCycle(m, { observation: OBS, proofs: [proof()] }, LATER);
    expect(memory.policy.version).toBe(m.policy.version);
    expect(memory.proposals).toEqual([]);
    expect(actions.some((a) => a.kind === "lossless-active")).toBe(false);
    expect(memory.experiments.at(-1)?.passed).toBe(true);
  });
});

describe("Theo agent — the quality ceiling and proof integrity hold in code", () => {
  it("rejects a proof whose measured quality drop exceeds the route ceiling", () => {
    const m = createTheoMemory("acme", "optimise", AT);
    const { memory, actions } = runTheoCycle(
      m,
      { observation: OBS, proofs: [proof({ qualityDeltaPercent: -3 })] }, // ceiling is 2%
      LATER,
    );
    expect(memory.policy.version).toBe(m.policy.version); // never published
    expect(memory.proposals).toEqual([]);
    expect(actions.some((a) => a.kind === "proof-rejected")).toBe(true);
    expect(memory.experiments.at(-1)?.passed).toBe(false);
  });

  it("rejects a proof with no verified saving", () => {
    const m = createTheoMemory("acme", "optimise", AT);
    const { memory } = runTheoCycle(m, { observation: OBS, proofs: [proof({ savingPercent: 0 })] }, LATER);
    expect(memory.policy.version).toBe(m.policy.version);
    expect(memory.experiments.at(-1)?.passed).toBe(false);
  });

  it("refuses a proof for a lever that is not an enforceable lossy lever", () => {
    const m = createTheoMemory("acme", "optimise", AT);
    const { memory, actions } = runTheoCycle(
      m,
      { observation: OBS, proofs: [proof({ lever: "progressive-disclosure" })] },
      LATER,
    );
    expect(memory.policy.version).toBe(m.policy.version);
    const rejection = actions.find((a) => a.kind === "proof-rejected");
    expect(rejection && rejection.kind === "proof-rejected" && rejection.reason).toContain("enforceable");
  });
});

describe("Theo agent — drift auto-rollback (never degrade, after rollout too)", () => {
  // Apply a lossy lever at a baseline retry rate, then observe a rise.
  function applied(baselineRetryRate: number): TheoMemory {
    const m = createTheoMemory("acme", "optimise", AT);
    const { memory } = runTheoCycle(
      m,
      { observation: { profile: PROFILE, price: PRICE, retryRate: baselineRetryRate }, proofs: [proof()] },
      LATER,
    );
    expect(memory.policy.version).toBe(m.policy.version + 1); // lever applied
    expect(memory.driftBaselines["tool-schema-description-trim"]?.retryRate).toBe(baselineRetryRate);
    return memory;
  }

  it("rolls a lever back when the retry rate rises past the threshold", () => {
    const appl = applied(0.10);
    const { memory, actions } = runTheoCycle(
      appl,
      { observation: { profile: PROFILE, price: PRICE, retryRate: 0.20 } }, // +10pp, over the 5pp threshold
      LATER,
    );
    expect(memory.policy.version).toBe(appl.policy.version + 1); // reverted = another version
    expect(memory.policy.levers.some((l) => l.lever === "tool-schema-description-trim")).toBe(false);
    expect(memory.rolledBack).toContain("tool-schema-description-trim");
    expect(actions.some((a) => a.kind === "rolled-back")).toBe(true);
  });

  it("leaves the lever in place when the retry rate barely moves", () => {
    const appl = applied(0.10);
    const { memory, actions } = runTheoCycle(
      appl,
      { observation: { profile: PROFILE, price: PRICE, retryRate: 0.12 } }, // +2pp, under threshold
      LATER,
    );
    expect(memory.policy.levers.some((l) => l.lever === "tool-schema-description-trim")).toBe(true);
    expect(actions.some((a) => a.kind === "rolled-back")).toBe(false);
  });

  it("rolls back when the FAILURE rate rises, even if retries are flat", () => {
    const m = createTheoMemory("acme", "optimise", AT);
    const { memory: appl } = runTheoCycle(
      m,
      { observation: { profile: PROFILE, price: PRICE, retryRate: 0.1, failureRate: 0.02 }, proofs: [proof()] },
      LATER,
    );
    expect(appl.policy.levers.some((l) => l.lever === "tool-schema-description-trim")).toBe(true);
    const { memory, actions } = runTheoCycle(
      appl,
      { observation: { profile: PROFILE, price: PRICE, retryRate: 0.1, failureRate: 0.20 } }, // failures +18pp, retries flat
      LATER,
    );
    expect(memory.policy.levers.some((l) => l.lever === "tool-schema-description-trim")).toBe(false);
    const rb = actions.find((a) => a.kind === "rolled-back");
    expect(rb && rb.kind === "rolled-back" && rb.reason).toContain("failure rate");
  });

  it("does not re-propose or re-apply a rolled-back lever", () => {
    const appl = applied(0.10);
    const rolled = runTheoCycle(appl, { observation: { profile: PROFILE, price: PRICE, retryRate: 0.20 } }, LATER).memory;
    // It is gone from the candidate queue...
    const next = runTheoCycle(rolled, { observation: { profile: PROFILE, price: PRICE, retryRate: 0.20 } }, LATER);
    expect(next.memory.hypotheses.map((h) => h.lever)).not.toContain("tool-schema-description-trim");
    // ...and a fresh proof for it is refused.
    const withProof = runTheoCycle(rolled, { observation: { profile: PROFILE, price: PRICE, retryRate: 0.20 }, proofs: [proof()] }, LATER);
    expect(withProof.memory.policy.levers.some((l) => l.lever === "tool-schema-description-trim")).toBe(false);
    expect(withProof.actions.some((a) => a.kind === "proof-rejected")).toBe(true);
  });

  it("does nothing when no retry rate is supplied", () => {
    const appl = applied(0.10);
    const { memory, actions } = runTheoCycle(appl, { observation: { profile: PROFILE, price: PRICE } }, LATER);
    expect(memory.policy.levers.some((l) => l.lever === "tool-schema-description-trim")).toBe(true);
    expect(actions.some((a) => a.kind === "rolled-back")).toBe(false);
  });
});

describe("Theo agent — initiating experiments", () => {
  it("from test autonomy upward, Theo emits gate requests for the next candidates", () => {
    const m = createTheoMemory("acme", "test", AT);
    const { actions } = runTheoCycle(m, { observation: OBS }, LATER);
    const gate = actions.find((a) => a.kind === "gate-requested");
    expect(gate && gate.kind === "gate-requested" && gate.levers.length).toBeGreaterThan(0);
  });

  it("at recommend autonomy, Theo proposes but does not self-initiate gate runs", () => {
    const m = createTheoMemory("acme", "recommend", AT);
    const { actions } = runTheoCycle(m, { observation: OBS }, LATER);
    expect(actions.some((a) => a.kind === "gate-requested")).toBe(false);
  });

  it("memory round-trips through a cycle without mutating the input", () => {
    const m: TheoMemory = createTheoMemory("acme", "optimise", AT);
    const before = JSON.stringify(m);
    runTheoCycle(m, { observation: OBS, proofs: [proof()] }, LATER);
    expect(JSON.stringify(m)).toBe(before); // input untouched (pure)
  });
});

describe("Theo agent — answering a proposal", () => {
  const LEVER = "tool-schema-description-trim";
  /** A recommend-mode agent with one open, proven proposal. */
  function proposed(): TheoMemory {
    const m = createTheoMemory("acme", "recommend", AT);
    return runTheoCycle(m, { observation: OBS, proofs: [proof()] }, LATER).memory;
  }

  it("accepting publishes the lever with its proof, so the proxy enforces it", () => {
    const before = proposed();
    expect(before.proposals.map((p) => p.lever)).toEqual([LEVER]);
    expect(policyToReductionConfig(before.policy).toolSchemas).toBe(true); // lossless tier only

    const decision = acceptProposal(before, LEVER, { retryRate: 0.04, failureRate: 0.01 }, LATER);
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    const after = decision.memory;
    expect(after.proposals).toEqual([]);
    expect(after.policy.version).toBe(before.policy.version + 1);
    const published = after.policy.levers.find((l) => l.lever === LEVER)!;
    expect(published.class).toBe("lossy");
    expect(published.gate).toEqual({ savingPercent: 30, qualityDeltaPercent: -0.5, grader: "tool-selection", provenAt: LATER });
    // The enforcement point now applies the lossy trim.
    expect(policyToReductionConfig(after.policy).toolSchemas).toMatchObject({ descriptions: "truncate" });
    // Drift is watched from today's rates.
    expect(after.driftBaselines[LEVER]).toEqual({ retryRate: 0.04, failureRate: 0.01, at: LATER });
    expect(JSON.stringify(before.proposals)).toContain(LEVER); // input untouched (pure)
  });

  it("an accepted lever is rolled back by the next cycle if retries rise", () => {
    const decision = acceptProposal(proposed(), LEVER, { retryRate: 0.02, failureRate: 0 }, LATER);
    if (!decision.ok) throw new Error(decision.reason);
    const { memory, actions } = runTheoCycle(
      decision.memory,
      { observation: { ...OBS, retryRate: 0.20, failureRate: 0 } },
      LATER,
    );
    expect(actions.some((a) => a.kind === "rolled-back" && a.lever === LEVER)).toBe(true);
    expect(memory.policy.levers.some((l) => l.lever === LEVER)).toBe(false);
  });

  it("refuses a proof that no longer fits a tightened ceiling", () => {
    const m = proposed();
    const tightened: TheoMemory = { ...m, policy: { ...m.policy, qualityCeilingPercent: 0.1 } };
    const decision = acceptProposal(tightened, LEVER, {}, LATER);
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toMatch(/above the current 0\.1% ceiling/);
  });

  it("refuses a lever with no open proposal, and one rolled back after drift", () => {
    const m = proposed();
    const none = acceptProposal(m, "stale-history-compaction", {}, LATER);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.reason).toMatch(/No open proposal/);
    const rolled = acceptProposal({ ...m, rolledBack: [LEVER] }, LEVER, {}, LATER);
    expect(rolled.ok).toBe(false);
  });

  it("rejecting closes the proposal and Theo neither re-proposes nor re-queues it", () => {
    const decision = rejectProposal(proposed(), LEVER, LATER);
    if (!decision.ok) throw new Error(decision.reason);
    expect(decision.memory.proposals).toEqual([]);
    expect(decision.memory.declined).toEqual([LEVER]);

    // A fresh passing proof arrives: still no proposal, and it is not queued.
    const next = runTheoCycle(decision.memory, { observation: OBS, proofs: [proof()] }, LATER);
    expect(next.memory.proposals).toEqual([]);
    expect(next.memory.hypotheses.some((h) => h.lever === LEVER)).toBe(false);
    expect(next.actions).toContainEqual({ kind: "proof-rejected", lever: LEVER, reason: "declined by the customer" });
  });

  it("a decline outranks auto-apply: optimise does not publish a declined lever", () => {
    const decision = rejectProposal(proposed(), LEVER, LATER);
    if (!decision.ok) throw new Error(decision.reason);
    const optimising: TheoMemory = { ...decision.memory, autonomy: "optimise" };
    const next = runTheoCycle(optimising, { observation: OBS, proofs: [proof()] }, LATER);
    expect(next.memory.policy.levers.some((l) => l.lever === LEVER)).toBe(false);
    expect(next.actions.some((a) => a.kind === "policy-published")).toBe(false);
  });

  it("reconsidering puts a declined lever back in play", () => {
    const declined = rejectProposal(proposed(), LEVER, LATER);
    if (!declined.ok) throw new Error(declined.reason);
    const back = reconsiderLever(declined.memory, LEVER, LATER);
    if (!back.ok) throw new Error(back.reason);
    expect(back.memory.declined).toEqual([]);
    const next = runTheoCycle(back.memory, { observation: OBS, proofs: [proof()] }, LATER);
    expect(next.memory.proposals.map((p) => p.lever)).toEqual([LEVER]);
    expect(reconsiderLever(back.memory, LEVER, LATER).ok).toBe(false); // nothing left to undo
  });
});

describe("Theo agent — drift rates use a recent window", () => {
  const at = (index: number): string => new Date(Date.UTC(2026, 10, 1) + index * 1000).toISOString();
  const ok = (index: number) => ({ timestamp: at(index), status: "succeeded" });
  const retry = (index: number) => ({ timestamp: at(index), status: "succeeded", duplicateOfRequestId: "x" });
  const failed = (index: number) => ({ timestamp: at(index), status: "failed" });

  it("an empty ledger gives zero rates", () => {
    expect(recentDriftRates([])).toEqual({ sampleSize: 0, retryRate: 0, failureRate: 0 });
  });

  it("a long clean history does not dilute a fresh rise", () => {
    // 5,000 clean requests, then 200 where one in five is a retry.
    const history = Array.from({ length: 5000 }, (_, i) => ok(i));
    const recent = Array.from({ length: DRIFT_WINDOW_EVENTS }, (_, i) => (i % 5 === 0 ? retry(5000 + i) : ok(5000 + i)));
    const rates = recentDriftRates([...history, ...recent]);
    expect(rates.sampleSize).toBe(DRIFT_WINDOW_EVENTS);
    expect(rates.retryRate).toBeCloseTo(0.2, 5); // whole-ledger would read 0.8%, under the 5-point line
  });

  it("takes the latest events by time, whatever order the spools were read in", () => {
    // Two spools concatenated: the older app's events come last in the array.
    const newer = [failed(10), failed(11)];
    const older = [ok(0), ok(1), ok(2)];
    const rates = recentDriftRates([...newer, ...older], 2);
    expect(rates).toEqual({ sampleSize: 2, retryRate: 0, failureRate: 1 });
  });
});
