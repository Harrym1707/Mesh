import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTheoMemory, type TheoMemory } from "../../sdk-js/src/theo-agent.js";
import { defaultTheoMemoryPath, loadTheoMemory, saveTheoMemory } from "../../sdk-js/src/theo-agent-store.js";
import type { TheoPolicyBundle } from "../../sdk-js/src/theo-policy.js";
import { blindToolId, extractBlindFeatures } from "../../sdk-js/src/blind-features.js";
import { parseDuration, readBlindKey, readGateKey, resolveQualityCeiling, routeScopeProblem, runTheoDecision, runTheoOnce, theoWatch, trialEvidence, type TheoRunOptions } from "./theo.js";

describe("mesh theo — interval parsing", () => {
  it("parses units and a bare seconds number", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("15m")).toBe(900_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration("45")).toBe(45_000);
  });

  it("rejects junk and non-positive intervals", () => {
    expect(() => parseDuration("soon")).toThrow();
    expect(() => parseDuration("5x")).toThrow();
    expect(() => parseDuration("0s")).toThrow();
  });
});

describe("mesh theo — readGateKey (unattended gate provisioning)", () => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-gatekey-"));

  it("reads and trims a key from a 0600 file", () => {
    const path = join(dir, "ok.key");
    writeFileSync(path, "  sk-secret-123\n", { mode: 0o600 });
    chmodSync(path, 0o600);
    const result = readGateKey(path);
    expect(result.key).toBe("sk-secret-123"); // trimmed
    expect(result.reason).toBeUndefined();
  });

  it("refuses a group/other-readable file instead of leaking the key", () => {
    const path = join(dir, "loose.key");
    writeFileSync(path, "sk-secret", { mode: 0o644 });
    chmodSync(path, 0o644);
    const result = readGateKey(path);
    expect(result.key).toBeUndefined();
    expect(result.reason).toMatch(/group\/other-readable|chmod 600/);
  });

  it("reports a missing file and an empty file without throwing", () => {
    expect(readGateKey(join(dir, "nope.key")).reason).toMatch(/not found/);
    const empty = join(dir, "empty.key");
    writeFileSync(empty, "   \n", { mode: 0o600 });
    chmodSync(empty, 0o600);
    const result = readGateKey(empty);
    expect(result.key).toBeUndefined();
    expect(result.reason).toMatch(/empty/);
  });
});

describe("mesh theo — the watch loop", () => {
  it("runs exactly maxTicks and sleeps between ticks, never after the last", async () => {
    let ticks = 0;
    let sleeps = 0;
    const ran = await theoWatch({
      tick: async () => { ticks += 1; },
      intervalMs: 1000,
      maxTicks: 3,
      sleep: async () => { sleeps += 1; },
    });
    expect(ran).toBe(3);
    expect(ticks).toBe(3);
    expect(sleeps).toBe(2); // between the three ticks, not after the third
  });

  it("stops promptly once shouldStop flips, mid-run", async () => {
    let ticks = 0;
    let stop = false;
    const ran = await theoWatch({
      tick: async () => { ticks += 1; if (ticks === 2) stop = true; },
      intervalMs: 1,
      maxTicks: 10,
      sleep: async () => {},
      shouldStop: () => stop,
    });
    expect(ran).toBe(2);
  });

  it("does not tick at all if asked to stop before starting", async () => {
    let ticks = 0;
    const ran = await theoWatch({
      tick: async () => { ticks += 1; },
      intervalMs: 1,
      sleep: async () => {},
      shouldStop: () => true,
    });
    expect(ran).toBe(0);
    expect(ticks).toBe(0);
  });
});

describe("mesh theo — --quality-ceiling can only tighten unless told otherwise", () => {
  it("lowering always takes effect", () => {
    expect(resolveQualityCeiling(2, 1, false)).toEqual({ ceilingPercent: 1 });
    expect(resolveQualityCeiling(2, 2, false)).toEqual({ ceilingPercent: 2 });
  });

  it("raising is ignored, with a note, without the explicit flag", () => {
    const resolved = resolveQualityCeiling(2, 4, false);
    expect(resolved.ceilingPercent).toBe(2);
    expect(resolved.note).toMatch(/looser than the current 2% and was ignored/);
  });

  it("raising with the flag works but never passes the 5% hard cap", () => {
    expect(resolveQualityCeiling(2, 4, true).ceilingPercent).toBe(4);
    const capped = resolveQualityCeiling(2, 50, true);
    expect(capped.ceilingPercent).toBe(5);
    expect(capped.note).toMatch(/RAISED from 2% to 5%/);
    // The cap also binds a request that would otherwise be ignored.
    expect(resolveQualityCeiling(5, 50, false).ceilingPercent).toBe(5);
  });
});

describe("mesh theo — answering proposals from the command line", () => {
  const LEVER = "tool-schema-description-trim";
  let ledgerDir: string;
  let policyPath: string;
  let options: TheoRunOptions;
  let printed: string[];

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "mesh-decide-"));
    ledgerDir = join(root, "ledger");
    mkdirSync(ledgerDir, { recursive: true });
    policyPath = join(root, "home", "theo-policy.json");
    options = { ledgerDir, customer: "local", maxSamples: 20, apply: false, policyPath };
    const memory: TheoMemory = {
      ...createTheoMemory("local", "recommend", "2026-11-10T00:00:00.000Z"),
      proposals: [{
        lever: LEVER,
        savingPercent: 12,
        qualityDeltaPercent: -0.4,
        grader: "agent",
        provenAt: "2026-11-10T09:00:00.000Z",
        message: `${LEVER}: proven to save ~12.0%`,
      }],
    };
    saveTheoMemory(defaultTheoMemoryPath(ledgerDir, "local"), memory);
    printed = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => { printed.push(String(line)); });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  const memoryNow = (): TheoMemory => loadTheoMemory(defaultTheoMemoryPath(ledgerDir, "local"))!;

  it("--proposals lists each one with the command that answers it, and changes nothing", () => {
    runTheoDecision({ ...options, listProposals: true });
    expect(printed.join("\n")).toContain(`mesh theo --accept ${LEVER}`);
    expect(printed.join("\n")).toContain(`mesh theo --reject ${LEVER}`);
    expect(memoryNow().proposals).toHaveLength(1);
    expect(existsSync(policyPath)).toBe(false);
  });

  it("--accept makes the lever live in the proxy's policy file and closes the proposal", () => {
    runTheoDecision({ ...options, accept: LEVER });
    const bundle = JSON.parse(readFileSync(policyPath, "utf8")) as TheoPolicyBundle;
    const live = bundle.default.levers.find((l) => l.lever === LEVER);
    expect(live?.gate?.grader).toBe("agent");
    expect(memoryNow().proposals).toEqual([]);
    expect(memoryNow().driftBaselines[LEVER]).toMatchObject({ retryRate: 0, failureRate: 0 });
  });

  it("--accept keeps a lever the user added to the policy file by hand, and says so", () => {
    // The file as `mesh start` first writes it, plus one lever the user opted into.
    const policy = createTheoMemory("local", "recommend", "2026-11-10T00:00:00.000Z").policy;
    mkdirSync(join(policyPath, ".."), { recursive: true });
    writeFileSync(policyPath, `${JSON.stringify({
      ...policy,
      levers: [...policy.levers, { lever: "tool-result-json-compaction", class: "lossless" }],
    }, null, 2)}\n`);

    runTheoDecision({ ...options, accept: LEVER });

    const bundle = JSON.parse(readFileSync(policyPath, "utf8")) as TheoPolicyBundle;
    const levers = bundle.default.levers.map((l) => l.lever);
    expect(levers).toContain(LEVER); // Theo's lever landed
    expect(levers).toContain("tool-result-json-compaction"); // the user's is still there
    expect(levers.filter((id) => id === "tool-result-json-compaction")).toHaveLength(1);
    expect(printed.join("\n")).toContain("Kept the lever you added by hand: tool-result-json-compaction.");
  });

  it("--accept says nothing about kept levers when the user added none", () => {
    runTheoDecision({ ...options, accept: LEVER });
    expect(printed.join("\n")).not.toContain("added by hand");
  });

  it("--accept with --route lands the lever on that route only, for a route with its own environment", () => {
    saveTheoMemory(defaultTheoMemoryPath(ledgerDir, "cheap"), { ...memoryNow(), customer: "cheap" });
    runTheoDecision({ ...options, customer: "cheap", accept: LEVER, route: "claude-haiku*" });
    const bundle = JSON.parse(readFileSync(policyPath, "utf8")) as TheoPolicyBundle;
    expect(bundle.default.levers.some((l) => l.lever === LEVER)).toBe(false);
    expect(bundle.routes?.[0]?.route).toBe("claude-haiku*");
    expect(bundle.routes?.[0]?.levers.some((l) => l.lever === LEVER)).toBe(true);
  });

  it("refuses a route-only accept in the environment the background service owns", () => {
    // The service writes 'local' to the default route each cycle, so this would
    // spread to every route. Nothing is changed.
    expect(() => runTheoDecision({ ...options, accept: LEVER, route: "claude-haiku*" })).toThrow(/would spread to every route/);
    expect(memoryNow().proposals).toHaveLength(1);
    expect(existsSync(policyPath)).toBe(false);
    expect(routeScopeProblem({ customer: "local", route: "x", allowLooserCeiling: true })).toMatch(/raise the ceiling/);
    // Tightening, or anything without a route, is unaffected.
    expect(routeScopeProblem({ customer: "local", route: "x" })).toBeUndefined();
    expect(routeScopeProblem({ customer: "local", accept: LEVER })).toBeUndefined();
  });

  it("--reject closes it without touching the policy; --reconsider undoes that", () => {
    runTheoDecision({ ...options, reject: LEVER });
    expect(memoryNow().proposals).toEqual([]);
    expect(memoryNow().declined).toEqual([LEVER]);
    expect(existsSync(policyPath)).toBe(false);
    runTheoDecision({ ...options, reconsider: LEVER });
    expect(memoryNow().declined).toEqual([]);
  });

  it("fails clearly for an unknown lever, and before Theo has ever run", () => {
    expect(() => runTheoDecision({ ...options, accept: "stale-history-compaction" })).toThrow(/No open proposal/);
    expect(() => runTheoDecision({ ...options, customer: "nobody", listProposals: true })).toThrow(/has not run/);
  });
});

describe("mesh theo — a cycle over traffic that carries tools", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("sees which tools go unused and queues a trim of those alone, without ever holding a name", async () => {
    const root = mkdtempSync(join(tmpdir(), "mesh-tooluse-"));
    const ledgerDir = join(root, ".mesh", "ledger");
    mkdirSync(ledgerDir, { recursive: true });
    const key = "the-key-mesh-start-wrote";
    writeFileSync(join(root, ".mesh", "blind.key"), `${key}\n`, { mode: 0o600 });
    expect(readBlindKey(ledgerDir)).toBe(key);

    // What `mesh start` spools for an agent that sends three tools and calls one of them.
    const tools = [
      { name: "run_shell", description: "Run a command. Never force a push. ".repeat(60), input_schema: { type: "object" } },
      { name: "start_subagent", description: "Start another agent to work in parallel. ".repeat(60), input_schema: { type: "object" } },
      { name: "schedule_wakeup", description: "Wake later to check on something. ".repeat(30), input_schema: { type: "object" } },
    ];
    const lines: string[] = [];
    for (let turn = 0; turn < 24; turn += 1) {
      const request = {
        model: "claude-haiku-4-5",
        system: "You are a coding agent.",
        tools,
        messages: [
          { role: "user", content: "Fix the failing test." },
          ...Array.from({ length: turn }, (_, index) => [
            { role: "assistant", content: [{ type: "tool_use", id: `t${index}`, name: "run_shell", input: { command: "npm test" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: `t${index}`, content: "1 failing" }] },
          ]).flat(),
        ],
      };
      lines.push(JSON.stringify({ requestId: `r${turn}`, applicationId: "proxy", timestamp: "2026-12-02T10:00:00.000Z", features: extractBlindFeatures(request, { hmacKey: key }) }));
    }
    writeFileSync(join(ledgerDir, "proxy-anthropic.features.jsonl"), `${lines.join("\n")}\n`);

    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => { printed.push(String(line)); });
    const result = await runTheoOnce({ ledgerDir, customer: "local", maxSamples: 20, apply: false, autonomy: "test" });
    const trim = result!.memory.hypotheses.find((h) => h.lever === "tool-schema-description-trim");
    expect(trim?.params).toEqual({ toolIds: [blindToolId("start_subagent", key), blindToolId("schedule_wakeup", key)].sort() });
    const output = printed.join("\n");
    expect(output).toContain("TOOLS: 3 sent, 1 called over 24 requests; 2 never called");
    const saved = readFileSync(defaultTheoMemoryPath(ledgerDir, "local"), "utf8");
    for (const name of ["run_shell", "start_subagent", "schedule_wakeup"]) {
      expect(saved).not.toContain(name);
      expect(output).not.toContain(name);
    }

    // No capture was given, so nothing can be replayed: he offers a live trial and starts nothing.
    const offer = result!.memory.proposals.find((proposal) => proposal.lever === "tool-schema-description-trim");
    expect(offer?.trial).toEqual({ minimumRequests: 50 });
    expect(output).toContain("TRIAL OFFERED: 1 lever(s) I can only prove on live traffic");
    expect(output).toContain("mesh theo --accept tool-schema-description-trim");
    expect(result!.memory.policy.levers.some((lever) => lever.lever === "tool-schema-description-trim")).toBe(false);

    // The customer says yes: the trim goes into the proxy's policy, marked as on trial, with no proof.
    const policyPath = join(root, ".mesh", "theo-policy.json");
    runTheoDecision({ ledgerDir, customer: "local", maxSamples: 20, apply: false, accept: "tool-schema-description-trim", policyPath });
    const written = JSON.parse(readFileSync(policyPath, "utf8")) as TheoPolicyBundle;
    const onTrial = written.default.levers.find((lever) => lever.lever === "tool-schema-description-trim")!;
    expect(onTrial.gate).toBeUndefined();
    expect(onTrial.trial).toMatchObject({ minimumRequests: 50, baseline: { retryRate: 0, failureRate: 0 } });
    expect(onTrial.params).toEqual(trim!.params);
    expect(printed.join("\n")).toContain("is on trial for new conversations");
  });

  it("reads a trial's evidence from the ledger: only requests since it began on which the lever acted", () => {
    const lever = "tool-schema-description-trim";
    const policy = {
      schemaVersion: 1 as const, user: "local", version: 2, qualityCeilingPercent: 2, updatedAt: "2026-12-03T10:00:00.000Z",
      levers: [{ lever, class: "lossy" as const, params: { toolIds: ["a1"] }, trial: { startedAt: "2026-12-03T10:00:00.000Z", minimumRequests: 50, baseline: { retryRate: 0, failureRate: 0 } } }],
    };
    const event = (timestamp: string, over: Record<string, unknown> = {}): never => ({
      schemaVersion: 1, requestId: timestamp, applicationId: "proxy", invoicePeriod: "2026-12", timestamp, provider: "anthropic", model: "claude-haiku-4-5",
      executionMode: "standard", pricingStatus: "priced", status: "succeeded", actualUsd: 0.009, levers: [{ leverId: lever, kind: "lossy", savedUsd: 0.001 }], ...over,
    }) as never;
    const evidence = trialEvidence(policy, [
      event("2026-12-03T09:59:00.000Z"),                                   // before the trial: not counted
      event("2026-12-03T10:01:00.000Z"),
      event("2026-12-03T10:02:00.000Z", { levers: [] }),                    // an older conversation, still on its old policy
      event("2026-12-03T10:03:00.000Z", { status: "failed" }),
      event("2026-12-03T10:04:00.000Z", { duplicateOfRequestId: "2026-12-03T10:01:00.000Z" }),
      event("2026-12-03T10:05:00.000Z"),
    ]);
    expect(evidence[lever]).toMatchObject({ requests: 4, retryRate: 0.25, failureRate: 0.25 });
    expect(evidence[lever]!.savingPercent).toBeCloseTo(10, 5); // 0.004 saved of 0.040 it would have cost
    // A lever that is not on trial has no evidence gathered.
    expect(trialEvidence({ ...policy, levers: [{ lever, class: "lossy" as const, params: { toolIds: ["a1"] } }] }, [])).toEqual({});
  });
});

