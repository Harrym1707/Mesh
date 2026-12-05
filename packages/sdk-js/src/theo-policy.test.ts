import { describe, expect, it } from "vitest";
import {
  LIVE_TRIAL_GRADER,
  defaultPolicy,
  leverMayRunOnTrial,
  leverOnTrial,
  policyToReductionConfig,
  withheldLevers,
  publishLever,
  policyCoverage,
  knownLeverIds,
  ENFORCEABLE_LEVERS,
  routeMatches,
  isPolicyBundle,
  asBundle,
  policyForRoute,
  bundleToReductionConfig,
  upsertRoutePolicy,
  mergePolicyIntoBundle,
  policyGateVerdicts,
  bundleGateVerdicts,
  type TheoPolicy,
  type TheoPolicyBundle,
  type TheoLever,
  type TheoGateProof,
} from "./theo-policy.js";

const AT = "2026-10-29T00:00:00.000Z";

describe("Theo policy", () => {
  it("only the scoped tool trim may run on a live trial; nothing else is enforced unproven", () => {
    const trial = { startedAt: AT, minimumRequests: 50, baseline: { retryRate: 0, failureRate: 0 } };
    const scoped: TheoLever = { lever: "tool-schema-description-trim", class: "lossy", params: { toolIds: ["a1"] }, trial };
    expect(leverMayRunOnTrial(scoped)).toBe(true);
    expect(leverOnTrial(scoped)).toBe(true);
    const onTrial = publishLever(defaultPolicy("u1", AT), scoped, AT);
    expect(policyToReductionConfig(onTrial).toolSchemas).toEqual({ descriptions: "truncate", onlyToolIds: ["a1"] });
    expect(policyGateVerdicts(onTrial)).toEqual({});
    expect(withheldLevers(onTrial)).toEqual([]);

    // The same marker on anything else changes nothing: withheld, and refused at publish.
    const everyTool: TheoLever = { lever: "tool-schema-description-trim", class: "lossy", trial };
    const effort: TheoLever = { lever: "output-effort-low", class: "lossy", trial };
    for (const lever of [everyTool, effort]) {
      expect(leverOnTrial(lever)).toBe(false);
      expect(() => publishLever(defaultPolicy("u1", AT), lever, AT)).toThrow(/without a gate proof/);
      const edited = { ...defaultPolicy("u1", AT), levers: [...defaultPolicy("u1", AT).levers, lever] };
      expect(policyToReductionConfig(edited).toolSchemas).toBe(true);
      expect(policyToReductionConfig(edited).outputEffort).toBeUndefined();
      expect(withheldLevers(edited).map((withheld) => withheld.lever)).toEqual([lever.lever]);
    }

    // Kept after its trial: enforced, and still no billing verdict, because it was not proven by replay.
    const kept: TheoLever = { lever: "tool-schema-description-trim", class: "lossy", params: { toolIds: ["a1"] }, gate: { savingPercent: 11, qualityDeltaPercent: 0, grader: LIVE_TRIAL_GRADER, provenAt: AT } };
    const after = publishLever(defaultPolicy("u1", AT), kept, AT);
    expect(policyToReductionConfig(after).toolSchemas).toEqual({ descriptions: "truncate", onlyToolIds: ["a1"] });
    expect(policyGateVerdicts(after)).toEqual({});
    // The same lever proven by the replay gate does carry one.
    const replayed = publishLever(defaultPolicy("u1", AT), { ...kept, gate: { ...kept.gate!, grader: "agent" } }, AT);
    expect(Object.keys(policyGateVerdicts(replayed))).toEqual(["tool-schema-description-trim"]);
  });

  it("a description trim that names tools trims only those", () => {
    const p = defaultPolicy("u1", AT);
    p.levers.push({ lever: "tool-schema-description-trim", class: "lossless", params: { tools: ["Agent", "Workflow"], maximumDescriptionTokens: 24 } });
    expect(policyToReductionConfig(p).toolSchemas).toEqual({ descriptions: "truncate", maximumDescriptionTokens: 24, onlyTools: ["Agent", "Workflow"] });
    // Theo's form: keyed hashes. An empty list is kept as a list, so it trims nothing.
    const byId = defaultPolicy("u1", AT);
    byId.levers.push({ lever: "tool-schema-description-trim", class: "lossless", params: { toolIds: ["a1", "b2"] } });
    expect(policyToReductionConfig(byId).toolSchemas).toEqual({ descriptions: "truncate", onlyToolIds: ["a1", "b2"] });
    const none = defaultPolicy("u1", AT);
    none.levers.push({ lever: "tool-schema-description-trim", class: "lossless", params: { toolIds: [] } });
    expect(policyToReductionConfig(none).toolSchemas).toEqual({ descriptions: "truncate", onlyToolIds: [] });
    const drop = defaultPolicy("u1", AT);
    drop.levers.push({ lever: "unused-tool-removal", class: "lossless", params: { toolIds: ["a1"] } });
    expect(policyToReductionConfig(drop).dropToolIds).toEqual(["a1"]);
    // With no names it trims every tool, as before.
    const all = defaultPolicy("u1", AT);
    all.levers.push({ lever: "tool-schema-description-trim", class: "lossless" });
    expect(policyToReductionConfig(all).toolSchemas).toEqual({ descriptions: "truncate" });
  });

  it("a new user's default policy is STRICT and lossless-only", () => {
    const p = defaultPolicy("u1", AT);
    expect(p.qualityCeilingPercent).toBe(2);
    expect(p.levers.every((l) => l.class === "lossless")).toBe(true);
    const config = policyToReductionConfig(p);
    expect(config.toolSchemas).toBe(true);
    expect(config.duplicateContext).toBe(true);
    expect(config.repairCachePrefix).toBe(true);
    expect(config.outputEffort).toBeUndefined();
  });

  it("applies lossless levers unconditionally", () => {
    const p: TheoPolicy = { ...defaultPolicy("u", AT), levers: [{ lever: "cache-prefix-repair", class: "lossless" }] };
    expect(policyToReductionConfig(p).repairCachePrefix).toBe(true);
  });

  it("hard-caps the quality ceiling: a lever past the max is withheld even if the policy ceiling is higher", () => {
    const over: TheoLever = { lever: "output-effort-low", class: "lossy", gate: { savingPercent: 30, qualityDeltaPercent: -6, grader: "g", provenAt: AT } };
    const p: TheoPolicy = { ...defaultPolicy("u", AT), qualityCeilingPercent: 20, levers: [over] };
    expect(policyToReductionConfig(p).outputEffort).toBeUndefined(); // 6% drop > hard max, withheld
    expect(withheldLevers(p)[0]?.reason).toContain("ceiling");
    const under: TheoLever = { ...over, gate: { savingPercent: 30, qualityDeltaPercent: -4, grader: "g", provenAt: AT } };
    const p2: TheoPolicy = { ...p, levers: [under] };
    expect(policyToReductionConfig(p2).outputEffort).toBe("low"); // 4% ≤ hard max, enforced
  });

  it("WITHHOLDS a lossy lever that carries no gate proof", () => {
    const p: TheoPolicy = { ...defaultPolicy("u", AT), levers: [{ lever: "output-effort-low", class: "lossy" }] };
    expect(policyToReductionConfig(p).outputEffort).toBeUndefined();
    expect(withheldLevers(p)[0]?.reason).toContain("no gate proof");
  });

  it("WITHHOLDS a lossy lever whose measured quality drop exceeds the route ceiling", () => {
    const lever: TheoLever = {
      lever: "output-effort-low", class: "lossy",
      gate: { savingPercent: 12, qualityDeltaPercent: -5, grader: "task-completion", provenAt: AT },
    };
    const p: TheoPolicy = { ...defaultPolicy("u", AT), qualityCeilingPercent: 2, levers: [lever] };
    expect(policyToReductionConfig(p).outputEffort).toBeUndefined();
    expect(withheldLevers(p)[0]?.reason).toContain("exceeds the 2% ceiling");
  });

  it("APPLIES a lossy lever proven within the ceiling", () => {
    const lever: TheoLever = {
      lever: "output-effort-low", class: "lossy",
      gate: { savingPercent: 5, qualityDeltaPercent: -0.3, grader: "task-completion", provenAt: AT },
    };
    const p: TheoPolicy = { ...defaultPolicy("u", AT), qualityCeilingPercent: 2, levers: [lever] };
    expect(policyToReductionConfig(p).outputEffort).toBe("low");
    expect(withheldLevers(p)).toHaveLength(0);
  });

  it("unused-tool-removal: maps the tool names to dropTools, but only with a gate proof within the ceiling", () => {
    const names = ["delete_record", "send_email"];
    // No proof → withheld (lossy), dropTools never set.
    const noProof: TheoPolicy = { ...defaultPolicy("u", AT),
      levers: [{ lever: "unused-tool-removal", class: "lossy", params: { tools: names } }] };
    expect(policyToReductionConfig(noProof).dropTools).toBeUndefined();
    expect(withheldLevers(noProof)[0]?.reason).toContain("no gate proof");
    // Proof within the ceiling → dropTools carries the operator's names.
    const proven: TheoPolicy = { ...defaultPolicy("u", AT), qualityCeilingPercent: 2,
      levers: [{ lever: "unused-tool-removal", class: "lossy", params: { tools: names },
        gate: { savingPercent: 40, qualityDeltaPercent: -0.2, grader: "task-completion", provenAt: AT } }] };
    expect(policyToReductionConfig(proven).dropTools).toEqual(names);
    // An empty name list maps to nothing even with a proof (no tools to drop).
    const emptyNames: TheoPolicy = { ...proven,
      levers: [{ ...proven.levers[0]!, params: { tools: [] } }] };
    expect(policyToReductionConfig(emptyNames).dropTools).toBeUndefined();
  });

  it("maps params for parameterised levers", () => {
    const p: TheoPolicy = {
      ...defaultPolicy("u", AT),
      levers: [
        { lever: "cache-ttl-5m", class: "lossless" },
        { lever: "fresh-tool-result-cap", class: "lossy", params: { maximumTokens: 600 },
          gate: { savingPercent: 4, qualityDeltaPercent: -0.5, grader: "tests", provenAt: AT } },
      ],
    };
    const config = policyToReductionConfig(p);
    expect(config.cacheTtl).toBe("5m");
    expect(config.freshToolResultCap).toEqual({ maximumTokens: 600 });
  });

  it("publishLever bumps the version, refuses lossy without proof, and never mutates the input", () => {
    const p = defaultPolicy("u", AT);
    const next = publishLever(p, { lever: "cache-ttl-5m", class: "lossless" }, "2026-10-29T01:00:00.000Z");
    expect(next.version).toBe(p.version + 1);
    expect(p.levers.some((l) => l.lever === "cache-ttl-5m")).toBe(false); // input untouched
    expect(next.levers.some((l) => l.lever === "cache-ttl-5m")).toBe(true);
    expect(() => publishLever(p, { lever: "output-effort-low", class: "lossy" }, AT)).toThrow(/without a gate proof/);
  });
});

describe("policyCoverage", () => {
  it("ENFORCEABLE_LEVERS stays in sync with knownLeverIds (every id in exactly one group)", () => {
    const known = knownLeverIds().sort();
    const members = ENFORCEABLE_LEVERS.flatMap((group) => group.members).sort();
    expect(members).toEqual(known); // same set, no duplicates, nothing missing
    expect(new Set(members).size).toBe(members.length);
  });

  it("the default policy is active on its three lossless levers and the rest are available", () => {
    const coverage = policyCoverage(defaultPolicy("u", AT));
    expect(coverage.activeCount).toBe(3); // tool-schema-compaction, duplicate-context-removal, cache-prefix-repair
    expect(coverage.heldCount).toBe(0);
    expect(coverage.enforceableCount).toBe(ENFORCEABLE_LEVERS.length);
    expect(coverage.availableCount).toBe(coverage.enforceableCount - 3);
    expect(coverage.activeCoveragePercent).toBeCloseTo((3 / coverage.enforceableCount) * 100, 6);
    const active = coverage.stands.filter((s) => s.state === "active").map((s) => s.lever).sort();
    expect(active).toEqual(["cache-prefix-repair", "duplicate-context-removal", "tool-schema-compaction"]);
  });

  it("a lossy lever with a passing proof is active; one over the ceiling is held with a reason", () => {
    const policy: TheoPolicy = {
      schemaVersion: 1, user: "u", version: 1, qualityCeilingPercent: 1, updatedAt: AT,
      levers: [
        { lever: "output-effort-low", class: "lossy",
          gate: { savingPercent: 20, qualityDeltaPercent: -0.5, grader: "tests", provenAt: AT } }, // clears 1%
        { lever: "output-cap", class: "lossy",
          gate: { savingPercent: 10, qualityDeltaPercent: -3, grader: "tests", provenAt: AT } },    // over 1%
      ],
    };
    const coverage = policyCoverage(policy);
    const effort = coverage.stands.find((s) => s.lever === "output-effort")!;
    const cap = coverage.stands.find((s) => s.lever === "output-cap")!;
    expect(effort.state).toBe("active");
    expect(cap.state).toBe("held");
    expect(cap.reason).toMatch(/exceeds the 1% ceiling/);
  });

  it("groups mutually-exclusive variants so one cache TTL counts as one active lever", () => {
    const policy: TheoPolicy = {
      schemaVersion: 1, user: "u", version: 1, qualityCeilingPercent: 2, updatedAt: AT,
      levers: [{ lever: "cache-ttl-1h", class: "lossless" }],
    };
    const coverage = policyCoverage(policy);
    const ttl = coverage.stands.find((s) => s.lever === "cache-ttl")!;
    expect(ttl.state).toBe("active");
    expect(coverage.activeCount).toBe(1); // not two, despite two TTL ids existing
  });
});

describe("per-route policy bundles", () => {
  const proven = (y: number): TheoGateProof => ({ savingPercent: 20, qualityDeltaPercent: y, grader: "tests", provenAt: AT });

  it("routeMatches: exact, trailing-* prefix, and catch-all", () => {
    expect(routeMatches("claude-sonnet-5-5", "claude-sonnet-5-5")).toBe(true);
    expect(routeMatches("claude-sonnet-5-5", "claude-haiku-5-5")).toBe(false);
    expect(routeMatches("claude-*", "claude-haiku-5-5")).toBe(true);
    expect(routeMatches("claude-*", "gpt-4o")).toBe(false);
    expect(routeMatches("*", "anything")).toBe(true);
    expect(routeMatches("", "anything")).toBe(true);
  });

  it("asBundle wraps a single policy; isPolicyBundle discriminates the two", () => {
    const single = defaultPolicy("u", AT);
    expect(isPolicyBundle(single)).toBe(false);
    const bundle = asBundle(single);
    expect(isPolicyBundle(bundle)).toBe(true);
    expect(bundle.default).toBe(single);
    expect(bundle.routes).toBeUndefined();
    expect(asBundle(bundle)).toBe(bundle); // a bundle passes straight through
  });

  it("policyForRoute returns the FIRST matching route, else the default", () => {
    const def = defaultPolicy("u", AT);
    const cheap: TheoPolicy = { ...def, route: "claude-haiku-5-5", qualityCeilingPercent: 5 };
    const anyClaude: TheoPolicy = { ...def, route: "claude-*", qualityCeilingPercent: 3 };
    const bundle: TheoPolicyBundle = { schemaVersion: 1, user: "u", default: def, routes: [cheap, anyClaude], updatedAt: AT };
    expect(policyForRoute(bundle, "claude-haiku-5-5")).toBe(cheap);   // specific wins (listed first)
    expect(policyForRoute(bundle, "claude-sonnet-5-5")).toBe(anyClaude); // falls to the prefix route
    expect(policyForRoute(bundle, "gpt-4o")).toBe(def);               // no route → default
  });

  it("enforces the SELECTED route's levers — a lever proven for one route does not leak to another", () => {
    const def = defaultPolicy("u", AT); // lossless-only
    const loose: TheoPolicy = {
      ...def, route: "claude-haiku-5-5", qualityCeilingPercent: 4,
      levers: [...def.levers, { lever: "output-effort-low", class: "lossy", gate: proven(-1) }],
    };
    const bundle: TheoPolicyBundle = { schemaVersion: 1, user: "u", default: def, routes: [loose], updatedAt: AT };
    // The route that proved the lossy lever gets it...
    expect(bundleToReductionConfig(bundle, "claude-haiku-5-5").outputEffort).toBe("low");
    // ...a different model falls to the default policy and does NOT.
    expect(bundleToReductionConfig(bundle, "claude-sonnet-5-5").outputEffort).toBeUndefined();
  });

  it("each route carries its OWN ceiling, and the hard cap still binds every route", () => {
    const def = defaultPolicy("u", AT);
    // ceiling 2 withholds a 3% drop; same lever clears on a route whose ceiling is 4
    const strict: TheoPolicy = { ...def, route: "gpt-4o", qualityCeilingPercent: 2,
      levers: [{ lever: "output-effort-low", class: "lossy", gate: proven(-3) }] };
    const loose: TheoPolicy = { ...strict, route: "claude-*", qualityCeilingPercent: 4 };
    // and the hard cap (5%) overrides a route that sets an absurd ceiling
    const reckless: TheoPolicy = { ...strict, route: "claude-opus-5-5", qualityCeilingPercent: 50,
      levers: [{ lever: "output-effort-low", class: "lossy", gate: proven(-6) }] };
    // specific routes before the catch-all prefix (first match wins)
    const bundle: TheoPolicyBundle = { schemaVersion: 1, user: "u", default: def, routes: [strict, reckless, loose], updatedAt: AT };
    expect(bundleToReductionConfig(bundle, "gpt-4o").outputEffort).toBeUndefined(); // 3% > 2% route ceiling
    expect(bundleToReductionConfig(bundle, "claude-sonnet-5-5").outputEffort).toBe("low"); // 3% ≤ 4%
    expect(bundleToReductionConfig(bundle, "claude-opus-5-5").outputEffort).toBeUndefined(); // 6% > hard cap 5%
  });

  it("mergePolicyIntoBundle (no route) replaces the default and PRESERVES existing routes", () => {
    const def = defaultPolicy("u", AT);
    const routePolicy: TheoPolicy = { ...def, route: "gpt-4o", qualityCeilingPercent: 4 };
    const existing: TheoPolicyBundle = { schemaVersion: 1, user: "u", default: def, routes: [routePolicy], updatedAt: AT };
    const newDefault: TheoPolicy = { ...def, version: 9, route: "should-be-dropped" };
    const merged = mergePolicyIntoBundle(existing, newDefault, undefined, "2026-10-30T00:00:00.000Z");
    expect(merged.default.version).toBe(9);
    expect(merged.default.route).toBeUndefined(); // the default carries no matcher
    expect(merged.routes).toHaveLength(1); // the gpt-4o route survived
    expect(merged.routes![0]).toBe(routePolicy);
  });

  it("mergePolicyIntoBundle (with route) upserts the route and PRESERVES the default + other routes", () => {
    const def = defaultPolicy("u", AT);
    const existing: TheoPolicyBundle = { schemaVersion: 1, user: "u", default: def,
      routes: [{ ...def, route: "gpt-4o" }], updatedAt: AT };
    const provenPolicy: TheoPolicy = { ...def, qualityCeilingPercent: 5,
      levers: [{ lever: "output-effort-low", class: "lossy", gate: proven(-1) }] };
    const merged = mergePolicyIntoBundle(existing, provenPolicy, "claude-haiku-5-5", "2026-10-30T00:00:00.000Z");
    expect(merged.default).toBe(def); // default untouched
    expect(merged.routes).toHaveLength(2); // gpt-4o kept + haiku added
    expect(policyForRoute(merged, "claude-haiku-5-5").route).toBe("claude-haiku-5-5");
    expect(bundleToReductionConfig(merged, "claude-haiku-5-5").outputEffort).toBe("low");
    expect(bundleToReductionConfig(merged, "gpt-4o").outputEffort).toBeUndefined();
  });

  it("mergePolicyIntoBundle with no existing bundle: default-write wraps; route-write seeds a strict default", () => {
    const policy: TheoPolicy = { ...defaultPolicy("u", AT), qualityCeilingPercent: 4 };
    const asDefault = mergePolicyIntoBundle(undefined, policy, undefined, AT);
    expect(asDefault.default.qualityCeilingPercent).toBe(4);
    expect(asDefault.routes).toBeUndefined();
    const asRoute = mergePolicyIntoBundle(undefined, policy, "claude-*", AT);
    expect(asRoute.default.qualityCeilingPercent).toBe(2); // a fresh STRICT default guards other models
    expect(asRoute.routes).toHaveLength(1);
    expect(asRoute.routes![0]?.route).toBe("claude-*");
  });

  it("upsertRoutePolicy adds then replaces a route, never mutating the input, and refuses a routeless policy", () => {
    const bundle = asBundle(defaultPolicy("u", AT));
    const r1: TheoPolicy = { ...bundle.default, route: "gpt-4o", qualityCeilingPercent: 3 };
    const added = upsertRoutePolicy(bundle, r1, "2026-10-29T02:00:00.000Z");
    expect(added.routes).toHaveLength(1);
    expect(bundle.routes).toBeUndefined(); // input untouched
    const r2: TheoPolicy = { ...r1, qualityCeilingPercent: 1 };
    const replaced = upsertRoutePolicy(added, r2, "2026-10-29T03:00:00.000Z");
    expect(replaced.routes).toHaveLength(1); // replaced, not appended
    expect(replaced.routes![0]?.qualityCeilingPercent).toBe(1);
    expect(() => upsertRoutePolicy(bundle, bundle.default, AT)).toThrow(/route/);
  });
});

describe("Theo policy — gate verdicts for the ledger", () => {
  const gate = (qualityDeltaPercent: number): TheoGateProof =>
    ({ savingPercent: 12, qualityDeltaPercent, grader: "agent", provenAt: "2026-11-10T09:00:00.000Z" });

  it("an enforced lossy lever gets an approved verdict that names its proof", () => {
    const p = publishLever(defaultPolicy("u1", AT), { lever: "stale-history-compaction", class: "lossy", gate: gate(-0.4) }, AT);
    expect(policyGateVerdicts(p)).toEqual({
      "stale-history-compaction": {
        ref: "theo-gate:stale-history-compaction:agent@2026-11-10T09:00:00.000Z",
        verdict: "approved",
      },
    });
  });

  it("a withheld lever gets no verdict, so its savings can never bill", () => {
    // Proof exists but its 3% drop is over the 2% ceiling: not enforced, not billable.
    const over = publishLever(defaultPolicy("u1", AT), { lever: "stale-history-compaction", class: "lossy", gate: gate(-3) }, AT);
    expect(policyGateVerdicts(over)).toEqual({});
    // A lossy lever written into the file with no proof at all.
    const unproven: TheoPolicy = { ...defaultPolicy("u1", AT), levers: [{ lever: "output-effort-low", class: "lossy" }] };
    expect(policyGateVerdicts(unproven)).toEqual({});
    // Lossless levers need no verdict.
    expect(policyGateVerdicts(defaultPolicy("u1", AT))).toEqual({});
  });

  it("verdicts follow the route that governs the model", () => {
    const cheap = publishLever({ ...defaultPolicy("u1", AT), route: "claude-haiku*" }, { lever: "output-effort-low", class: "lossy", gate: gate(-1) }, AT);
    const bundle: TheoPolicyBundle = { schemaVersion: 1, user: "u1", default: defaultPolicy("u1", AT), routes: [cheap], updatedAt: AT };
    expect(Object.keys(bundleGateVerdicts(bundle, "claude-haiku-5-5"))).toEqual(["output-effort-low"]);
    expect(bundleGateVerdicts(bundle, "claude-sonnet-5-5")).toEqual({});
  });
});
