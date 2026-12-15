/**
 * Offline tests for the sandbox loop. No network: the model is a stub script
 * (test/stub-claude.mjs), MESH is replaced by a fake, and the pass-through is
 * started but never receives a request.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import http from "node:http";
import zlib from "node:zlib";
import { REPO, freePort, startPassThrough, type Exchange } from "../lib/claude-harness.js";
import { captureTo, digestRequest, redactBody, redactHeaders, redactText, responseText, usageFromResponse } from "./capture.js";
import { captureDiff, firstDifference, readSessions } from "./capture-diff.js";
import { SETTLE_STEP, claudeArgs, claudeEnv, readOutcome, tagLine } from "./claude.js";
import { isVariantPath, readLedger, startMesh, variantLevers, variantPolicy } from "./mesh.js";
import { THEO_PATH, meshHomeFor, policyPathFor, theoChoose, theoJudge } from "./theo.js";
import { blindToolId, extractBlindFeatures } from "../../packages/sdk-js/src/blind-features.js";
import { random, rng } from "./fixtures.js";
import { startNaiveFront, stripCacheMarks } from "./naive.js";
import { buildReports, cacheStateDiffers, compare, filterRows, median, quantile, readRows, readRunsFile, renderReport, reportText } from "./report.js";
import {
  Cleanup, HourlyBudget, defaultOptions, newTag, parseRunnerArgs, removeSessionFolders, rotate, runSandbox,
  type RunnerDeps, type RunnerOptions,
} from "./runner.js";
import { CLASSIFY_INSTRUCTIONS, batchClassify, classifyItems, labelOf } from "./tasks/batch-classify.js";
import { CODING_BUGS, codingFiles, codingFix, codingFixes } from "./tasks/coding-fix.js";
import { SMALL, containsAnswer, docFixture, docQa, docQaSmall } from "./tasks/doc-qa.js";
import { TASKS, drawTasks, selectTasks, weightedTasks, workloadWeights } from "./tasks/index.js";
import { LEAN_ANSWER, leanControl } from "./tasks/lean-control.js";
import { supportChat, supportFacts, supportTurns } from "./tasks/support-chat.js";
import { opsFixture, readToolCalls, toolHeavy } from "./tasks/tool-heavy.js";
import type { LimitRow, MeshIdentity, ModelUsage, PathName, Phase, Row, RunRow, Task } from "./types.js";
import {
  addUsage, callTotal, detectLimit, limitWaitMs, ownTokens, parseClaudeOutput, parseReset, priceTokens, publishedPrice, reportedTokens,
  stepUsage, totalCost, THIRTY_MINUTES_MS,
} from "./usage.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STUB = join(HERE, "test", "stub-claude.mjs");
const SERVER = join(HERE, "fixtures", "ops-mcp-server.mjs");
const LIMIT_TEXT = "You've hit your session limit · resets 1am (Europe/London)";

let scratch: string;
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "mesh-sandbox-test-")); });
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

const workdir = (name: string): string => {
  const folder = join(scratch, name);
  mkdirSync(folder, { recursive: true });
  return folder;
};

// ---------------------------------------------------------------- fixtures

describe("fixtures are a pure function of their seed", () => {
  it("gives the same sequence for the same seed and a different one for another", () => {
    const draw = (seed: number): number[] => { const r = random(seed); return Array.from({ length: 8 }, () => r.int(0, 1_000_000)); };
    expect(draw(7)).toEqual(draw(7));
    expect(draw(7)).not.toEqual(draw(8));
  });

  it("generates every task's fixture identically twice", () => {
    expect(codingFiles()).toEqual(codingFiles());
    expect(docFixture()).toEqual(docFixture());
    expect(opsFixture()).toEqual(opsFixture());
    expect(classifyItems()).toEqual(classifyItems());
    expect(supportTurns()).toEqual(supportTurns());
    expect(docFixture(1).document).not.toEqual(docFixture(2).document);
  });

  it("writes byte-identical files into two fresh folders", () => {
    const read = (folder: string, path: string): string => readFileSync(join(folder, path), "utf8");
    for (const task of [codingFix, toolHeavy]) {
      const a = workdir(`${task.id}-a`);
      const b = workdir(`${task.id}-b`);
      task.setup(a);
      task.setup(b);
      const files = (folder: string): string[] => (readdirSync(folder, { recursive: true }) as string[]).filter((path) => !existsSync(join(folder, path, "."))).sort();
      expect(files(a)).toEqual(files(b));
      // mcp.json names its own folder; everything else is the same bytes.
      for (const path of files(a).filter((name) => name !== "mcp.json")) expect(read(a, path)).toEqual(read(b, path));
    }
  });

  it("sizes the long inputs as the tasks describe them", () => {
    const tokens = (text: string): number => text.length / 4;
    expect(tokens(docFixture().document)).toBeGreaterThan(25_000);
    expect(tokens(docFixture().document)).toBeLessThan(35_000);
    expect(tokens(CLASSIFY_INSTRUCTIONS)).toBeGreaterThan(3_000);
    expect(classifyItems()).toHaveLength(5);
    expect(supportChat.steps.length).toBeGreaterThanOrEqual(6);
    expect(supportChat.steps.length).toBeLessThanOrEqual(8);
    // The coding task is one session of several turns over a repository of several files.
    expect(codingFix.steps.map((step) => step.session)).toEqual(["fresh", "resume", "resume"]);
    expect(Object.keys(codingFiles()).filter((path) => path.startsWith("src/"))).toHaveLength(7);
    expect(new Set(CODING_BUGS.map((bug) => bug.file)).size).toBe(3);
    expect(docQa.steps).toHaveLength(4);
  });

  it("registers six weighted tasks with distinct ids and workloads, and a zero-weight probe", () => {
    // The rule-keeping tasks (rules.test.ts) are registered too, all at weight zero under one workload.
    const spend = TASKS.filter((task) => !task.id.startsWith("rule-"));
    expect(Object.fromEntries(spend.map((task) => [task.id, task.weight]))).toEqual({
      "coding-fix": 25, "doc-qa": 12, "support-chat": 10, "tool-heavy": 12, "batch-classify": 6, "lean-control": 6, "doc-qa-small": 0, "helper-team": 0, "helper-build": 0,
    });
    expect(new Set(spend.map((task) => task.workload)).size).toBe(9);
    expect(weightedTasks().map((task) => task.id)).not.toContain("doc-qa-small");
    // The probe is the smallest document the default model caches (4,096 tokens), with one resumed step.
    expect(docFixture(undefined, SMALL).document.length / 4).toBeGreaterThan(4_500);
    expect(docFixture(undefined, SMALL).document.length / 4).toBeLessThan(8_000);
    expect(docQaSmall.steps.map((step) => step.session)).toEqual(["fresh", "resume"]);
    expect(workloadWeights()).toMatchObject({ total: 71, byWorkload: { "coding agent": 25, "already lean": 6 } });
    expect(() => selectTasks(["nope"])).toThrow(/No task is called nope/);
  });
});

// ----------------------------------------------------------------- graders

describe("graders", () => {
  it("lean-control: the right city passes, another fails", () => {
    expect(leanControl.grade({ workdir: scratch, replies: [`${LEAN_ANSWER}.`] }).pass).toBe(true);
    expect(leanControl.grade({ workdir: scratch, replies: ["Sydney"] }).pass).toBe(false);
    expect(leanControl.grade({ workdir: scratch, replies: [] }).pass).toBe(false);
  });

  it("support-chat: the last reply must carry all four early facts", () => {
    const facts = supportFacts();
    const earlier = Array.from({ length: supportChat.steps.length - 1 }, () => "Noted.");
    const full = `Account ${facts.account}, router ${facts.router}, error ${facts.errorCode}, reference ${facts.reference}.`;
    expect(supportChat.grade({ workdir: scratch, replies: [...earlier, full] })).toEqual({ pass: true, detail: "hand-over note has all four facts" });
    const partial = supportChat.grade({ workdir: scratch, replies: [...earlier, full.replace(facts.reference, "FLT-00-XXX")] });
    expect(partial.pass).toBe(false);
    expect(partial.detail).toContain("reference");
    // The facts being in an earlier reply is not enough.
    expect(supportChat.grade({ workdir: scratch, replies: [full, ...earlier] }).pass).toBe(false);
  });

  it("doc-qa: every planted answer must be present, as a whole figure", () => {
    const { questions } = docFixture();
    const right = questions.map((question) => `It is ${question.answer}.`);
    expect(docQa.grade({ workdir: scratch, replies: right }).pass).toBe(true);
    const wrong = [...right];
    wrong[2] = "It has 999 loading bays.";
    const graded = docQa.grade({ workdir: scratch, replies: wrong });
    expect(graded.pass).toBe(false);
    expect(graded.detail).toContain("question 3");
    expect(containsAnswer("rated at 784 kVA", "784")).toBe(true);
    expect(containsAnswer("rated at 7845 kVA", "784")).toBe(false);
    expect(containsAnswer("gate EA-272.", "EA-272")).toBe(true);
  });

  it("batch-classify: every label must match", () => {
    const items = classifyItems();
    expect(items.map((item) => item.label)).toContain("LEGAL_ESCALATION");
    expect(batchClassify.grade({ workdir: scratch, replies: items.map((item) => `${item.label.toLowerCase()}.\n`) }).pass).toBe(true);
    const replies = items.map((item) => item.label);
    replies[1] = "BILLING because of the charge";
    const graded = batchClassify.grade({ workdir: scratch, replies });
    expect(graded.pass).toBe(false);
    expect(graded.detail).toContain("message 2");
    expect(labelOf(" billing. ")).toBe("BILLING");
  });

  it("coding-fix: fails with the bugs, needs all three fixed, and fails if a test file is touched", () => {
    const apply = (folder: string, files: Record<string, string>): void => {
      for (const [path, content] of Object.entries(files)) writeFileSync(join(folder, path), content);
    };
    const folder = workdir("coding");
    codingFix.setup(folder);
    const broken = codingFix.grade({ workdir: folder, replies: [] });
    expect(broken).toEqual({ pass: false, detail: "6 test(s) still fail" });

    // Any two of the three fixes leave tests failing: each bug has to be found.
    for (const pair of [[0, 1], [0, 2], [1, 2]]) {
      const partial = workdir(`coding-${pair.join("")}`);
      codingFix.setup(partial);
      apply(partial, codingFixes(undefined, pair));
      expect(codingFix.grade({ workdir: partial, replies: [] }).detail).toMatch(/test\(s\) still fail/);
    }

    apply(folder, codingFixes());
    expect(codingFix.grade({ workdir: folder, replies: [] })).toEqual({ pass: true, detail: "every test passes and the test files are unchanged" });

    const test = join(folder, "test/invoice.test.js");
    writeFileSync(test, `${readFileSync(test, "utf8")}\n// edited\n`);
    expect(codingFix.grade({ workdir: folder, replies: [] })).toEqual({ pass: false, detail: "test files changed or removed: test/invoice.test.js" });
  }, 60_000);

  it("tool-heavy: needs the three calls with the right arguments and the refund figure", () => {
    const fixture = opsFixture();
    const folder = workdir("tools");
    toolHeavy.setup(folder);
    const log = (calls: Array<{ tool: string; arguments: Record<string, unknown> }>): void =>
      writeFileSync(join(folder, "tool-calls.jsonl"), calls.map((call) => `${JSON.stringify(call)}\n`).join(""));
    const right = [
      { tool: "lookup_order", arguments: { order_id: fixture.orderId } },
      { tool: "lookup_policy", arguments: { policy_id: fixture.policyId } },
      { tool: "compute_refund", arguments: { order_id: fixture.orderId, policy_id: fixture.policyId, reason: "changed_mind" } },
    ];
    const answer = `The refund is £${fixture.refundDue}, after a ${fixture.restockingFeePercent}% restocking fee.`;

    expect(toolHeavy.grade({ workdir: folder, replies: [answer] }).pass).toBe(false); // no log at all
    log(right);
    expect(toolHeavy.grade({ workdir: folder, replies: [answer] }).pass).toBe(true);
    expect(toolHeavy.grade({ workdir: folder, replies: ["The refund is £1.00."] }).detail).toContain("does not state the refund");
    expect(toolHeavy.grade({ workdir: folder, replies: [`It is £9${fixture.refundDue}.`] }).pass).toBe(false);
    log(right.slice(0, 2));
    expect(toolHeavy.grade({ workdir: folder, replies: [answer] }).detail).toContain("compute_refund");
    log([right[0]!, right[1]!, { tool: "compute_refund", arguments: { order_id: "ORD-00000", policy_id: fixture.policyId } }]);
    expect(toolHeavy.grade({ workdir: folder, replies: [answer] }).pass).toBe(false);
  });
});

// ------------------------------------------------------- the MCP fixture

/** Speak newline-delimited JSON-RPC to the server and collect the answers. */
function askServer(args: string[], requests: unknown[]): Promise<Array<Record<string, any>>> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [SERVER, ...args], { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.on("error", fail);
    child.on("close", () => done(out.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, any>)));
    child.stdin.end(requests.map((request) => `${JSON.stringify(request)}\n`).join(""));
  });
}

describe("the MCP server fixture", () => {
  it("offers about thirty tools with long descriptions and answers from the task's data, logging each call", async () => {
    const fixture = opsFixture();
    const folder = workdir("mcp");
    toolHeavy.setup(folder);
    const config = JSON.parse(readFileSync(join(folder, "mcp.json"), "utf8")) as { mcpServers: { ops: { command: string; args: string[] } } };
    expect(config.mcpServers.ops.args[0]).toBe(SERVER);

    const call = (id: number, name: string, input: Record<string, unknown>): unknown => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: input } });
    const replies = await askServer(config.mcpServers.ops.args.slice(1), [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      call(3, "lookup_order", { order_id: fixture.orderId }),
      call(4, "lookup_policy", { policy_id: fixture.policyId }),
      call(5, "compute_refund", { order_id: fixture.orderId, policy_id: fixture.policyId }),
      call(6, "compute_refund", { order_id: fixture.orderId, policy_id: "RP-NOPE" }),
      call(7, "no_such_tool", {}),
    ]);
    const byId = new Map(replies.map((reply) => [reply.id as number, reply]));
    expect(replies).toHaveLength(7); // the notification gets no answer
    expect(byId.get(1)!.result.protocolVersion).toBe("2025-06-18");

    const tools = byId.get(2)!.result.tools as Array<{ name: string; description: string; inputSchema: { type: string } }>;
    expect(tools.length).toBeGreaterThanOrEqual(28);
    expect(tools.length).toBeLessThanOrEqual(32);
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(600);
      expect(tool.inputSchema.type).toBe("object");
    }

    const payload = (id: number): Record<string, any> => JSON.parse(byId.get(id)!.result.content[0].text) as Record<string, any>;
    expect(payload(3).returns_policy_id).toBe(fixture.policyId);
    expect(payload(4).restocking_fee_percent).toBe(fixture.restockingFeePercent);
    expect(payload(5).refund_due).toBe(fixture.refundDue);
    expect(payload(6).found).toBe(false);
    expect(byId.get(7)!.error.code).toBe(-32602);

    // The grader reads the log the server itself wrote.
    expect(readToolCalls(folder).map((entry) => entry.tool)).toEqual(["lookup_order", "lookup_policy", "compute_refund", "compute_refund"]);
    expect(toolHeavy.grade({ workdir: folder, replies: [`Refund due: £${payload(5).refund_due}`] }).pass).toBe(true);
  });

  it("makes the refund unreachable by arithmetic on the order and policy alone", () => {
    const fixture = opsFixture();
    const order = fixture.data.orders[fixture.orderId]!;
    const goods = Number(order.items[0]!.unit_price) * order.items[0]!.quantity;
    const naive = goods * (1 - fixture.restockingFeePercent / 100);
    expect(Math.abs(naive - Number(fixture.refundDue))).toBeGreaterThan(1);
  });
});

// ------------------------------------------------------- usage and cost

const stepJson = (models: Record<string, Record<string, number>>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "result", subtype: "success", is_error: false, api_error_status: null, num_turns: 1, result: "ok", session_id: "s",
  usage: {}, modelUsage: models, ...extra,
});

describe("usage and cost", () => {
  const perToken = (id: string, tokens: { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }): number | null =>
    id.startsWith("unknown") ? null : tokens.input * 1 + tokens.output * 5 + tokens.cacheRead * 0.1 + tokens.cacheWrite5m * 1.25 + tokens.cacheWrite1h * 2;

  it("reads each model's tokens by class, with the CLI's own 5m/1h split", () => {
    const usage = stepUsage(stepJson({
      "claude-haiku-4-5": { inputTokens: 10, outputTokens: 4, cacheReadInputTokens: 300, cacheCreationInputTokens: 100, cacheCreationEphemeral5mInputTokens: 40, cacheCreationEphemeral1hInputTokens: 60 },
    }), perToken);
    expect(usage).toEqual({ "claude-haiku-4-5": { input: 10, output: 4, cacheRead: 300, cacheWrite5m: 40, cacheWrite1h: 60, usd: 10 + 20 + 30 + 50 + 120 } });
  });

  it("assigns an older CLI's call-wide 1h writes without counting them twice", () => {
    const usage = stepUsage(stepJson(
      { small: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 30 }, big: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 100 } },
      { usage: { cache_creation: { ephemeral_1h_input_tokens: 110, ephemeral_5m_input_tokens: 20 } } },
    ), perToken);
    expect(usage.big).toMatchObject({ cacheWrite1h: 100, cacheWrite5m: 0 });
    expect(usage.small).toMatchObject({ cacheWrite1h: 10, cacheWrite5m: 20 });
    expect(Object.keys(usage)).toEqual(["small", "big"]);
  });

  it("sums every step and every model, and stays unpriced if any part is", () => {
    const total: Record<string, ModelUsage> = {};
    addUsage(total, stepUsage(stepJson({ a: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }), perToken));
    addUsage(total, stepUsage(stepJson({
      a: { inputTokens: 5, outputTokens: 1, cacheReadInputTokens: 100, cacheCreationInputTokens: 0 },
      b: { inputTokens: 7, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    }), perToken));
    expect(total.a).toEqual({ input: 15, output: 3, cacheRead: 100, cacheWrite5m: 0, cacheWrite1h: 0, usd: 20 + 20 });
    expect(total.b!.usd).toBe(7);
    expect(totalCost(total)).toBe(47);

    addUsage(total, stepUsage(stepJson({ "unknown-model": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }), perToken));
    expect(totalCost(total)).toBeNull();
    expect(totalCost({})).toBeNull();
  });

  it("prices the default model from MESH's published list, and more for a 1h write than a 5m one", () => {
    const tokens = { input: 1000, output: 100, cacheRead: 0, cacheWrite5m: 1000, cacheWrite1h: 0 };
    const fiveMinute = publishedPrice("claude-haiku-4-5", tokens);
    const oneHour = publishedPrice("claude-haiku-4-5-20251001", { ...tokens, cacheWrite5m: 0, cacheWrite1h: 1000 });
    expect(fiveMinute).not.toBeNull();
    expect(oneHour!).toBeGreaterThan(fiveMinute!);
    expect(publishedPrice("not-a-model", tokens)).toBeNull();
  });

  it("finds the result object in what the CLI printed", () => {
    expect(parseClaudeOutput("")).toBeNull();
    expect(parseClaudeOutput("Error: not logged in")).toBeNull();
    expect(parseClaudeOutput('warning: something\n{"type":"result","result":"x"}\n')).toEqual({ type: "result", result: "x" });
  });
});

// ------------------------------------------------------------- the limit

describe("the usage limit", () => {
  it("is recognised from the CLI's 429 result and from its wording, and nothing else is", () => {
    expect(detectLimit({ is_error: true, api_error_status: 429, result: LIMIT_TEXT })).toBe(LIMIT_TEXT);
    expect(detectLimit({ is_error: true, api_error_status: null, result: "You've reached your weekly limit · resets Dec 3, 9am (Europe/London)" })).toContain("weekly limit");
    expect(detectLimit({ is_error: true, api_error_status: 500, result: "Internal server error" })).toBeNull();
    expect(detectLimit({ is_error: false, api_error_status: null, result: "The limit of the function is 4." })).toBeNull();
    expect(detectLimit(null)).toBeNull();
  });

  it("turns the outcome into a limit, not an error", () => {
    const outcome = readOutcome(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, result: LIMIT_TEXT }), "", false);
    expect(outcome).toEqual({ kind: "limit", message: LIMIT_TEXT });
  });

  it("reads the reset time in its own time zone", () => {
    const at = (iso: string): Date => new Date(iso);
    // Winter: London is on UTC.
    expect(parseReset(LIMIT_TEXT, at("2026-11-29T22:00:00Z"))?.toISOString()).toBe("2026-11-30T01:00:00.000Z");
    expect(parseReset(LIMIT_TEXT, at("2026-11-29T00:30:00Z"))?.toISOString()).toBe("2026-11-29T01:00:00.000Z");
    // Summer: London is an hour ahead of UTC.
    expect(parseReset("limit · resets 3pm (Europe/London)", at("2026-07-01T10:00:00Z"))?.toISOString()).toBe("2026-07-01T14:00:00.000Z");
    expect(parseReset("resets 1:30pm (America/New_York)", at("2026-11-29T12:00:00Z"))?.toISOString()).toBe("2026-11-29T18:30:00.000Z");
    expect(parseReset("resets at 13:00 (UTC)", at("2026-11-29T14:00:00Z"))?.toISOString()).toBe("2026-11-30T13:00:00.000Z");
    expect(parseReset("resets Dec 3, 9am (Europe/London)", at("2026-11-29T12:00:00Z"))?.toISOString()).toBe("2026-12-03T09:00:00.000Z");
  });

  it("gives null for what it cannot read", () => {
    const now = new Date("2026-11-29T12:00:00Z");
    expect(parseReset("You've hit your session limit", now)).toBeNull();
    expect(parseReset("resets in 3 hours", now)).toBeNull();
    expect(parseReset("resets 25pm (Europe/London)", now)).toBeNull();
    expect(parseReset("resets 1am (Not/AZone)", now)).toBeNull();
    expect(parseReset("resets Mar 3, 9am (UTC)", now)).toBeNull(); // months away: a misreading, not a reset
  });

  it("waits until the reset plus a minute, thirty minutes when unknown, never under five", () => {
    const now = new Date("2026-11-29T22:00:00Z");
    expect(limitWaitMs(LIMIT_TEXT, now)).toEqual({ waitMs: 3 * 60 * 60 * 1000 + 60_000, resetsAt: new Date("2026-11-30T01:00:00Z") });
    expect(limitWaitMs("You've hit your session limit", now)).toEqual({ waitMs: THIRTY_MINUTES_MS, resetsAt: null });
    expect(limitWaitMs(LIMIT_TEXT, new Date("2026-11-30T00:59:30Z")).waitMs).toBe(5 * 60 * 1000);
  });
});

// ------------------------------------------------------ the claude call

describe("the claude call", () => {
  const call = (task: typeof leanControl, index = 0, resume: string | null = null): string[] =>
    claudeArgs({ model: "m", workdir: "/w", step: task.steps[index]!, resume, persistSession: resume !== null });

  it("shapes a custom-agent step: own system prompt, no built-in tools, no settings, no user MCP", () => {
    const args = call(leanControl);
    expect(args.slice(0, 5)).toEqual(["-p", "--model", "m", "--output-format", "json"]);
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args[args.indexOf("--system-prompt") + 1]).toBe("You answer in as few words as possible.");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--no-session-persistence");
    expect(args).not.toContain("--resume");
  });

  it("leaves Claude Code as itself for the coding task, and puts the allow-list last", () => {
    const args = call(codingFix);
    expect(args).not.toContain("--system-prompt");
    expect(args).not.toContain("--tools");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(args.slice(args.indexOf("--allowedTools") + 1)).toEqual(codingFix.steps[0]!.allowedTools);
  });

  it("resumes a session and passes the task's MCP config", () => {
    const resumed = call(supportChat, 1, "session-1");
    expect(resumed[resumed.indexOf("--resume") + 1]).toBe("session-1");
    expect(resumed).not.toContain("--no-session-persistence");
    const tools = call(toolHeavy);
    expect(tools[tools.indexOf("--mcp-config") + 1]).toBe("/w/mcp.json");
    expect(tools.slice(tools.indexOf("--allowedTools") + 1)).toEqual(["mcp__ops"]);
  });

  it("puts the proxy address in the child's environment only, and step choices on every path", () => {
    const direct = claudeEnv(toolHeavy.steps[0]!, {});
    const proxied = claudeEnv(toolHeavy.steps[0]!, { ANTHROPIC_BASE_URL: "http://127.0.0.1:1", ENABLE_TOOL_SEARCH: "true" });
    expect(direct.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(proxied.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:1");
    // tool-heavy turns tool search off everywhere, so the paths send the same tools.
    expect(direct.ENABLE_TOOL_SEARCH).toBe("false");
    expect(proxied.ENABLE_TOOL_SEARCH).toBe("false");
    expect(direct.MAX_THINKING_TOKENS).toBe("0");
    // The token reminder is left alone unless the run pins it off, and then it is off on every path.
    expect(direct.CLAUDE_CODE_TOTAL_TOKENS_REMINDER).toBeUndefined();
    expect(claudeEnv(toolHeavy.steps[0]!, {}, true).CLAUDE_CODE_TOTAL_TOKENS_REMINDER).toBe("off");
    expect(claudeEnv(codingFix.steps[0]!, { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" }, true).CLAUDE_CODE_TOTAL_TOKENS_REMINDER).toBe("off");
    expect(claudeEnv(codingFix.steps[0]!, { ENABLE_TOOL_SEARCH: "true" })).toMatchObject({ ENABLE_TOOL_SEARCH: "true" });
    expect(claudeEnv(codingFix.steps[0]!, {}).MAX_THINKING_TOKENS).toBeUndefined();
    expect(process.env.ANTHROPIC_BASE_URL).not.toBe("http://127.0.0.1:1");
  });

  it("reads errors that are not the limit as errors, keeping what was billed", () => {
    expect(readOutcome("", "claude: command not found", false)).toMatchObject({ kind: "error", error: "claude: command not found" });
    expect(readOutcome("", "", true)).toMatchObject({ kind: "error", error: "timed out: no output" });
    const maxTurns = readOutcome(JSON.stringify(stepJson({ m: { inputTokens: 9, outputTokens: 1 } }, { is_error: true, subtype: "error_max_turns", result: "", num_turns: 3 })), "", false);
    expect(maxTurns).toMatchObject({ kind: "error", error: "error_max_turns", turns: 3, tokens: { m: { input: 9, output: 1 } } });
  });
});

// ------------------------------------------------------------ the report

const MESH: MeshIdentity = { version: "0.2.6", build: "checkout@abc1234", bin: "/repo/packages/cli/src/main.ts" };

function row(over: Partial<RunRow> & { path: PathName; round: string; costUsd: number | null }): RunRow {
  return {
    schema: 2, kind: "run", at: "2026-11-29T10:00:00.000Z", draw: 1, task: "t", workload: "w", phase: "repeat" as Phase, model: "claude-haiku-4-5",
    claudeVersion: "2.1.330", mesh: MESH, conditions: { tokenReminder: "natural", cacheTag: true }, usage: { "claude-haiku-4-5": { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, usd: over.costUsd } },
    turns: 1, durationMs: 1000, pass: true, detail: "ok", error: null, ...over,
  };
}

/** One round: a direct and a pass-through run at `base`, and a MESH run `percent` away from it. */
const round = (id: string, base: number, percent: number, over: Partial<RunRow> = {}): RunRow[] => [
  row({ path: "direct", round: id, costUsd: base, ...over }),
  row({ path: "passthrough", round: id, costUsd: base * 1.1, ...over }),
  row({ path: "mesh", round: id, costUsd: base * (1 + percent / 100), ...over }),
];

describe("report maths", () => {
  it("takes quantiles by linear interpolation", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.25)).toBe(1.75);
    expect(quantile([5], 0.75)).toBe(5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([])).toBeNull();
  });

  it("reports the median of paired differences with its interquartile range", () => {
    const rows = [...round("r1", 1.0, -10), ...round("r2", 2.0, -6), ...round("r3", 0.5, -2), ...round("r4", 4.0, -4), ...round("r5", 1.0, -8)];
    const result = compare(rows, "direct");
    expect(result.pairs).toBe(5);
    expect(result.medianPercent).toBeCloseTo(-6, 9);
    expect(result.q1).toBeCloseTo(-8, 9);
    expect(result.q3).toBeCloseTo(-4, 9);
    expect(result.noise).toBe(false);
    expect(result.fewPairs).toBe(false);
    // Against the pass-through, which cost 10% more than direct in every round.
    expect(compare(rows, "passthrough").medianPercent).toBeCloseTo(((0.94 - 1.1) / 1.1) * 100, 9);
  });

  it("says noise when the range straddles zero, and too few pairs under four", () => {
    const straddling = compare([...round("r1", 1, -5), ...round("r2", 1, 4), ...round("r3", 1, -1), ...round("r4", 1, 6)], "direct");
    expect(straddling.noise).toBe(true);
    const one = compare(round("r1", 1, -1), "direct");
    expect(one).toMatchObject({ pairs: 1, noise: false, fewPairs: true });
    expect(compare([], "direct")).toMatchObject({ pairs: 0, medianPercent: null });
  });

  it("pairs only within a round and a task, and only runs that completed and were priced", () => {
    const rows = [
      row({ path: "direct", round: "r1", task: "a", costUsd: 1 }),
      row({ path: "mesh", round: "r1", task: "b", costUsd: 5 }),               // other task
      row({ path: "mesh", round: "r2", task: "a", costUsd: 5 }),               // other round
      row({ path: "direct", round: "r3", task: "a", costUsd: 1 }),
      row({ path: "mesh", round: "r3", task: "a", costUsd: 0.5, error: "step 1: timed out", pass: false }), // did not complete
      row({ path: "direct", round: "r4", task: "a", costUsd: 1 }),
      row({ path: "mesh", round: "r4", task: "a", costUsd: null }),            // unpriced
      row({ path: "direct", round: "r5", task: "a", costUsd: 2 }),
      row({ path: "mesh", round: "r5", task: "a", costUsd: 1 }),               // the only pair
    ];
    expect(compare(rows, "direct")).toMatchObject({ pairs: 1, medianPercent: -50 });

    // A weighted round can draw the same task twice: each draw is its own pair.
    const twice = [
      row({ path: "direct", round: "r1", draw: 1, task: "a", costUsd: 1 }),
      row({ path: "mesh", round: "r1", draw: 1, task: "a", costUsd: 0.9 }),
      row({ path: "direct", round: "r1", draw: 2, task: "a", costUsd: 2 }),
      row({ path: "mesh", round: "r1", draw: 2, task: "a", costUsd: 1 }),
    ];
    const pairs = compare(twice, "direct");
    expect(pairs.pairs).toBe(2);
    expect(pairs.medianPercent).toBeCloseTo(-30, 9);
  });

  it("keeps the phases apart, groups by workload, and reports medians and pass rates per path", () => {
    const rows: Row[] = [
      ...round("r1", 1, -10, { workload: "coding agent" }),
      ...round("r2", 3, -10, { workload: "coding agent" }),
      ...round("r1", 0.1, 0, { workload: "already lean", task: "lean" }),
      ...round("r1", 9, 50, { workload: "coding agent", phase: "first" }),
    ];
    const [report] = buildReports(rows);
    expect(report!.repeat.workloads.map((item) => item.workload)).toEqual(["already lean", "coding agent"]);
    // Each workload carries its weight from the task registry, out of the registry's total.
    expect(report!.repeat.workloads.map((item) => item.weight)).toEqual([6, 25]);
    expect(report!.totalWeight).toBe(71);
    expect(renderReport(report!)).toContain("coding agent   (weight 25 of 71)");
    expect(renderReport(report!)).toContain("already lean   (weight 6 of 71)");
    expect(buildReports(rows, { byWorkload: { "coding agent": 3 }, total: 4 })[0]!.repeat.workloads.map((item) => item.weight)).toEqual([null, 3]);
    const coding = report!.repeat.workloads[1]!;
    expect(coding.paths.direct).toEqual({ samples: 2, medianUsd: 2, runs: 2, passed: 2, errors: 0, medianCacheRead: 0, medianCacheWrite: 0 });
    expect(coding.paths.mesh.medianUsd).toBeCloseTo(1.8, 9);
    expect(coding.meshVsDirect.medianPercent).toBeCloseTo(-10, 9);
    expect(report!.repeat.overall.meshVsDirect.pairs).toBe(3);
    expect(report!.first.workloads).toHaveLength(1);
    expect(report!.first.workloads[0]!.meshVsDirect.medianPercent).toBeCloseTo(50, 9);
    expect(report!.flags).toEqual([]);
    expect(report!.runs).toBe(12);
    expect(report!.rounds).toBe(2);
  });

  it("flags a workload where MESH passes less often than direct, whatever it saved", () => {
    const rows: Row[] = [
      ...round("r1", 1, -40), ...round("r2", 1, -40),
      // In round 2 MESH was much cheaper and got the answer wrong.
    ];
    (rows[5] as RunRow).pass = false;
    const [report] = buildReports(rows);
    expect(report!.repeat.workloads[0]!.qualityRegression).toBe(true);
    expect(report!.flags).toHaveLength(1);
    expect(report!.flags[0]).toContain("QUALITY REGRESSION");
    const text = renderReport(report!);
    expect(text).toContain("!!! QUALITY REGRESSION: MESH passed 1/2, direct 2/2");
    expect(text).not.toContain("No quality regression");

    // A run that did not complete counts against the pass rate too.
    const errored: Row[] = [...round("r1", 1, 0)];
    Object.assign(errored[2]!, { pass: false, error: "step 1: timed out" });
    expect(buildReports(errored)[0]!.repeat.workloads[0]!.qualityRegression).toBe(true);
    // MESH passing more often than direct is not a flag.
    const better: Row[] = [...round("r1", 1, 0)];
    (better[0] as RunRow).pass = false;
    expect(buildReports(better)[0]!.flags).toEqual([]);
  });

  it("states the cost basis, the build and the date range, and leaves limit rows out of the pass rate", () => {
    const limit: LimitRow = {
      schema: 2, kind: "limit", at: "2026-11-29T12:00:00.000Z", round: "r2", draw: 1, task: "t", workload: "w", path: "mesh", phase: "first",
      model: "claude-haiku-4-5", claudeVersion: "2.1.330", mesh: MESH, conditions: { tokenReminder: "natural", cacheTag: true }, message: LIMIT_TEXT, resetsAt: "2026-11-30T01:00:00.000Z",
    };
    const rows: Row[] = [...round("r1", 1, -1, { at: "2026-11-28T09:00:00.000Z" }), limit];
    const [report] = buildReports(rows);
    expect(report).toMatchObject({ from: "2026-11-28T09:00:00.000Z", to: "2026-11-29T12:00:00.000Z", runs: 3, limitStops: 1, models: ["claude-haiku-4-5"] });
    expect(report!.repeat.workloads[0]!.paths.mesh).toMatchObject({ runs: 1, passed: 1 });
    const text = renderReport(report!);
    expect(text).toContain("API-rate equivalents");
    expect(text).toContain("subscription login");
    expect(text).toContain("0.2.6 (checkout@abc1234)");
    expect(text).toContain("2026-11-28T09:00:00Z to 2026-11-29T12:00:00Z");
    expect(text).toContain("1 usage-limit stop");
    expect(text).toContain("too few pairs to call");
    expect(text).toContain("No quality regression");
  });

  it("filters by build and by date, and reports each build on its own", () => {
    const other: MeshIdentity = { version: "0.2.7", build: "f00dfeed", bin: "/home/.mesh/bin/mesh" };
    const rows: Row[] = [
      ...round("r1", 1, -1, { at: "2026-11-20T00:00:00.000Z" }),
      ...round("r2", 1, -1, { at: "2026-11-29T00:00:00.000Z" }),
      ...round("r3", 1, -9, { at: "2026-11-29T00:00:00.000Z", mesh: other }),
    ];
    expect(buildReports(rows).map((report) => report.mesh.build)).toEqual(["checkout@abc1234", "f00dfeed"]);
    expect(filterRows(rows, { meshBuild: "f00dfeed" })).toHaveLength(3);
    expect(filterRows(rows, { meshBuild: "abc1234" })).toHaveLength(6);
    expect(filterRows(rows, { meshBuild: "0.2.7" })).toHaveLength(3);
    expect(filterRows(rows, { meshBuildExact: "abc1234" })).toHaveLength(0);
    expect(filterRows(rows, { since: "2026-11-25" })).toHaveLength(6);
    expect(filterRows(rows, { since: "2026-11-25", meshBuild: "abc1234" })).toHaveLength(3);
    expect(() => filterRows(rows, { since: "yesterday-ish" })).toThrow(/--since/);
  });

  it("reads runs.jsonl, skipping a line cut short, and says so when there is nothing", () => {
    const file = join(scratch, "runs.jsonl");
    writeFileSync(file, `${JSON.stringify(row({ path: "direct", round: "r1", costUsd: 1 }))}\n\n{"kind":"run","at":"2026\n`);
    expect(readRows(file)).toHaveLength(1);
    expect(readRows(join(scratch, "absent.jsonl"))).toEqual([]);
    expect(reportText(join(scratch, "nowhere"), {}, false)).toContain("No runs recorded");
    expect(JSON.parse(reportText(scratch, {}, true)).reports[0].runs).toBe(1);
  });
});

// ------------------------------------------------------------ the runner

describe("runner pieces", () => {
  it("rotates the path order from round to round", () => {
    const paths: PathName[] = ["direct", "passthrough", "mesh"];
    expect(rotate(paths, 0)).toEqual(["direct", "passthrough", "mesh"]);
    expect(rotate(paths, 1)).toEqual(["passthrough", "mesh", "direct"]);
    expect(rotate(paths, 2)).toEqual(["mesh", "direct", "passthrough"]);
    expect(rotate(paths, 3)).toEqual(rotate(paths, 0));
  });

  it("holds runs to the hourly budget", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const budget = new HourlyBudget(2, () => clock, async (ms) => { sleeps.push(ms); clock += ms; });
    expect(await budget.take()).toBe(0);
    clock += 60_000;
    expect(await budget.take()).toBe(0);
    clock += 60_000;
    // Two starts in the last hour: wait until the first is an hour old.
    expect(await budget.take()).toBe(60 * 60 * 1000 - 120_000 + 1000);
    expect(sleeps).toHaveLength(1);
    expect(await budget.take()).toBeGreaterThan(0);
  });

  it("parses the options, with Haiku 4.5 and 40 runs an hour by default", () => {
    expect(parseRunnerArgs([])).toMatchObject({ model: "claude-haiku-4-5", rounds: 1, loop: false, maxRunsPerHour: 40, claude: "claude", mesh: { kind: "checkout" }, paths: ["direct", "passthrough", "mesh"], all: false, perRound: 6 });
    expect(parseRunnerArgs([]).tasks).toBeUndefined();
    expect(parseRunnerArgs(["--all", "--per-round", "9", "--seed", "42"])).toMatchObject({ all: true, perRound: 9, seed: 42 });
    expect(() => parseRunnerArgs(["--seed", "x"])).toThrow(/whole number/);
    const parsed = parseRunnerArgs(["--tasks", "lean-control,tool-heavy", "--paths", "direct,mesh", "--rounds", "3", "--loop", "--max-runs-per-hour", "10", "--claude", "/x/claude", "--model", "claude-sonnet-5-5", "--mesh-bin", "/y/mesh", "--json"]);
    expect(parsed).toMatchObject({ tasks: ["lean-control", "tool-heavy"], paths: ["direct", "mesh"], rounds: 3, loop: true, maxRunsPerHour: 10, claude: "/x/claude", model: "claude-sonnet-5-5", mesh: { kind: "bin", path: "/y/mesh" }, json: true });
    expect(parseRunnerArgs(["--installed"]).mesh).toEqual({ kind: "installed" });
    expect(() => parseRunnerArgs(["--paths", "direct,sideways"])).toThrow(/No path is called sideways/);
    expect(() => parseRunnerArgs(["--tasks", "nope"])).toThrow(/No task is called nope/);
    expect(() => parseRunnerArgs(["--rounds", "0"])).toThrow(/whole number/);
    expect(() => parseRunnerArgs(["--optimise"])).toThrow(/Unknown option/);
  });

  it("removes only its own session folders", () => {
    const projects = join(scratch, "projects");
    const root = "/private/var/folders/xy/T/mesh-sandbox-AbC123";
    const mine = "-private-var-folders-xy-T-mesh-sandbox-AbC123-support-chat-Zz9Zz9";
    const other = "-private-var-folders-xy-T-mesh-sandbox-AbC123-doc-qa-Qq1Qq1";
    const someoneElses = "-Users-someone-code-project";
    for (const name of [mine, other, someoneElses]) mkdirSync(join(projects, name), { recursive: true });

    removeSessionFolders(root, `${root}/support-chat-Zz9Zz9`, projects);
    expect(readdirSync(projects).sort()).toEqual([other, someoneElses].sort());
    removeSessionFolders(root, root, projects);
    expect(readdirSync(projects)).toEqual([someoneElses]);
    // A root that is not one of ours is never acted on.
    removeSessionFolders("/Users/someone/code", "/Users/someone/code/project", projects);
    expect(readdirSync(projects)).toEqual([someoneElses]);
  });
});

type StubCall = {
  n: number; argv: string[]; options: Record<string, any>; flags: string[]; cwd: string; prompt: string;
  env: { ANTHROPIC_BASE_URL: string | null; ENABLE_TOOL_SEARCH: string | null; MAX_THINKING_TOKENS: string | null; CLAUDE_CODE_TOTAL_TOKENS_REMINDER: string | null };
  envKeys: string[];
};

/** A private copy of the stub with its plan beside it. */
function stub(plan: Record<string, unknown>): { claude: string; calls: () => StubCall[] } {
  const folder = workdir("stub");
  const claude = join(folder, "stub-claude.mjs");
  copyFileSync(STUB, claude);
  writeFileSync(join(folder, "plan.json"), JSON.stringify(plan));
  return {
    claude,
    calls: () => {
      const path = join(folder, "calls.jsonl");
      return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as StubCall) : [];
    },
  };
}

const FAKE_MESH_URL = "http://127.0.0.1:9";
const fakeDeps = (extra: Partial<RunnerDeps> = {}): Partial<RunnerDeps> => ({
  log: () => {},
  identifyMesh: () => MESH,
  startMesh: async () => ({ url: FAKE_MESH_URL, stop: () => {}, healthy: async () => true }),
  ...extra,
});

/** The token reminder pinned off unless a test says otherwise, so no settling calls are mixed into the counts. */
const options = (claude: string, over: Partial<RunnerOptions>): RunnerOptions =>
  ({ ...defaultOptions(), claude, out: join(scratch, "out"), tokenReminder: "off", ...over });

/** What a correct agent would say and do, for the tasks the end-to-end run uses. */
function goodPlan(): Record<string, unknown> {
  return {
    replies: [
      { match: "capital city of Australia", reply: "Canberra" },
      { match: "hand-over note", reply: "Hand-over note. The customer said:\n{{history}}" },
      { match: "Some tests in this repository fail", reply: "Six tests fail, from three causes." },
      { match: "Now fix what you found", reply: "Fixed all three.", write: codingFixes() },
      { match: "Run the whole suite once more", reply: "All pass. Three one-line changes." },
      ...classifyItems().map((item) => ({ match: item.message, reply: item.label })),
    ],
    defaultReply: "Understood.",
  };
}

describe("weighted rounds", () => {
  const weighted = (id: string, weight: number): Task => ({ ...leanControl, id, workload: id, weight });

  it("draws tasks in proportion to their weights, whatever the weights add up to", () => {
    const draws = 71_000;
    const counts = new Map<string, number>();
    for (const task of drawTasks(TASKS, draws, rng(20261129))) counts.set(task.id, (counts.get(task.id) ?? 0) + 1);
    const total = TASKS.reduce((sum, task) => sum + task.weight, 0);
    expect(counts.has("doc-qa-small")).toBe(false); // weight zero: never drawn
    for (const task of weightedTasks()) {
      const expected = (task.weight / total) * draws;
      // Within 5% of its share: 25 of 71 for the coding task, 6 of 71 for the lean one.
      expect(Math.abs(counts.get(task.id)! - expected) / expected).toBeLessThan(0.05);
    }
    // The same ratios at another scale give the same draw: nothing is normalised to 100.
    const scaled = TASKS.map((task) => ({ ...task, weight: task.weight * 3.5 }));
    expect(drawTasks(scaled, 200, rng(5)).map((task) => task.id)).toEqual(drawTasks(TASKS, 200, rng(5)).map((task) => task.id));
  });

  it("is repeatable from a seed, can draw a task twice, and never draws a weight of zero", () => {
    const tasks = [weighted("a", 1), weighted("b", 0), weighted("c", 3)];
    const once = drawTasks(tasks, 400, rng(11)).map((task) => task.id);
    expect(once).toEqual(drawTasks(tasks, 400, rng(11)).map((task) => task.id));
    expect(once).not.toEqual(drawTasks(tasks, 400, rng(12)).map((task) => task.id));
    expect(once).not.toContain("b");
    expect(once.filter((id) => id === "c").length).toBeGreaterThan(once.filter((id) => id === "a").length * 2);
    expect(drawTasks(tasks, 3, () => 0).map((task) => task.id)).toEqual(["a", "a", "a"]);
    expect(drawTasks(tasks, 1, () => 0.999999)[0]!.id).toBe("c");
    expect(drawTasks(tasks, 1, () => 0.25)[0]!.id).toBe("c"); // exactly on the boundary belongs to the next task
    expect(() => drawTasks([weighted("z", 0)], 1, rng(1))).toThrow(/weight above zero/);
    expect(() => drawTasks([weighted("z", -1)], 1, rng(1))).toThrow(/invalid weight/);
  });

  it("fills each round from the draw unless --tasks or --all says otherwise", async () => {
    const registry = [weighted("light", 1), weighted("heavy", 4)];
    const plan = { replies: [{ match: "capital city of Australia", reply: "Canberra" }] };
    const tasksOf = (file: string): string[] => (readRows(file) as RunRow[]).filter((written) => written.phase === "first").map((written) => `${written.round.split("-").pop()}:${written.draw}:${written.task}`);
    const runWith = async (name: string, over: Partial<RunnerOptions>, deps: Partial<RunnerDeps> = {}): Promise<string[]> => {
      const cleanup = new Cleanup();
      try {
        await runSandbox(options(stub(plan).claude, { paths: ["direct"], out: join(scratch, name), ...over }), cleanup, fakeDeps({ tasks: registry, ...deps }));
      } finally { cleanup.run(); }
      return tasksOf(join(scratch, name, "runs.jsonl"));
    };

    // The default: each round is a weighted draw from the seeded source.
    const expected = drawTasks(registry, 6, rng(99)).map((task) => task.id);
    const drawn = await runWith("weighted", { perRound: 3, rounds: 2 }, { random: rng(99) });
    expect(drawn).toEqual([
      `r1:1:${expected[0]}`, `r1:2:${expected[1]}`, `r1:3:${expected[2]}`,
      `r2:1:${expected[3]}`, `r2:2:${expected[4]}`, `r2:3:${expected[5]}`,
    ]);
    // --seed gives the same source without one being passed in.
    expect(await runWith("seeded", { perRound: 3, rounds: 2, seed: 99 })).toEqual(drawn);
    // --all: every task once a round, in registry order.
    expect(await runWith("all", { all: true, perRound: 3 })).toEqual(["r1:1:light", "r1:2:heavy"]);
    // --tasks overrides both.
    expect(await runWith("listed", { tasks: ["heavy"], all: true, perRound: 3 })).toEqual(["r1:1:heavy"]);
  }, 120_000);
});

describe("the runner, end to end against a stub claude", () => {
  it("runs every task on every path in both phases, records one line a run, and cleans up", async () => {
    const { claude, calls } = stub(goodPlan());
    process.env.SANDBOX_TEST_CANARY = "must-not-reach-the-child";
    const cleanup = new Cleanup();
    const seen: Row[] = [];
    let result;
    try {
      result = await runSandbox(
        options(claude, { tasks: ["lean-control", "support-chat", "coding-fix"], rounds: 2 }),
        cleanup,
        fakeDeps({ onRow: (written: Row) => seen.push(written) }),
      );
    } finally {
      cleanup.run();
      delete process.env.SANDBOX_TEST_CANARY;
    }
    const root = cleanup.root!;

    expect(result).toMatchObject({ runs: 36, limits: 0, stopped: "finished", settingsUntouched: true, mesh: MESH });
    const rows = readRows(join(scratch, "out", "runs.jsonl")) as RunRow[];
    expect(rows).toHaveLength(36); // 3 tasks x 3 paths x 2 phases x 2 rounds
    expect(rows).toEqual(seen);

    // Exactly the fields the record is meant to have, and nothing about the machine.
    for (const written of rows) {
      expect(Object.keys(written).sort()).toEqual([
        "at", "claudeVersion", "conditions", "costUsd", "detail", "draw", "durationMs", "error", "kind", "mesh", "model", "pass",
        "path", "phase", "round", "schema", "task", "turns", "usage", "workload",
      ]);
      expect(written).toMatchObject({ kind: "run", schema: 2, pass: true, error: null, model: "claude-haiku-4-5", claudeVersion: "0.0.0-stub", mesh: MESH, conditions: { tokenReminder: "off", cacheTag: true } });
      expect(written.costUsd).toBeGreaterThan(0);
      expect(JSON.stringify(written)).not.toContain(root);
    }

    // Each task on each path: first, then repeat, back to back.
    for (let index = 0; index < rows.length; index += 2) {
      expect([rows[index]!.phase, rows[index + 1]!.phase]).toEqual(["first", "repeat"]);
      expect([rows[index + 1]!.task, rows[index + 1]!.path, rows[index + 1]!.round]).toEqual([rows[index]!.task, rows[index]!.path, rows[index]!.round]);
    }
    // The path order rotates between rounds.
    const rounds = [...new Set(rows.map((written) => written.round))];
    expect(rounds).toHaveLength(2);
    const order = (id: string): PathName[] => [...new Set(rows.filter((written) => written.round === id).map((written) => written.path))];
    expect(order(rounds[0]!)).toEqual(["direct", "passthrough", "mesh"]);
    expect(order(rounds[1]!)).toEqual(["passthrough", "mesh", "direct"]);

    // Usage is summed over every step: seven turns of chat, five output tokens each.
    // The stub, like the real CLI, reports a resumed session's running totals,
    // so adding its reports up would give 5+10+...+35 = 140, not 35.
    const chat = rows.find((written) => written.task === "support-chat")!;
    expect(chat.turns).toBe(7);
    expect(chat.usage["claude-haiku-4-5"]!.output).toBe(35);
    const turns = supportTurns();
    const tokensOf = (text: string): number => Math.ceil(text.length / 4);
    // Each turn is written to the cache once, and each later turn reads all the earlier ones.
    expect(chat.usage["claude-haiku-4-5"]!.cacheWrite5m + chat.usage["claude-haiku-4-5"]!.cacheWrite1h).toBe(turns.reduce((sum, turn) => sum + tokensOf(turn), 0));
    expect(chat.usage["claude-haiku-4-5"]!.cacheRead).toBe(turns.reduce((sum, _turn, index) => sum + tokensOf(turns.slice(0, index).join("")), 0));
    expect(chat.usage["claude-haiku-4-5"]!.cacheRead).toBeGreaterThan(0);
    expect(chat.usage["claude-haiku-4-5"]!.cacheWrite1h).toBeGreaterThan(0);
    expect(chat.usage["claude-haiku-4-5"]!.cacheWrite5m).toBeGreaterThan(0);
    expect(chat.detail).toBe("hand-over note has all four facts");

    const made = calls();
    expect(made).toHaveLength(12 * (1 + 7 + 3));
    const byUrl = (url: string | null): StubCall[] => made.filter((call) => call.env.ANTHROPIC_BASE_URL === url);
    // The proxy address reaches the child by its environment, per path.
    expect(byUrl(null)).toHaveLength(made.length / 3);
    expect(byUrl(FAKE_MESH_URL)).toHaveLength(made.length / 3);
    const passThrough = made.filter((call) => call.env.ANTHROPIC_BASE_URL !== null && call.env.ANTHROPIC_BASE_URL !== FAKE_MESH_URL);
    expect(passThrough).toHaveLength(made.length / 3);
    expect(new Set(passThrough.map((call) => call.env.ANTHROPIC_BASE_URL)).size).toBe(1);
    expect(passThrough[0]!.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // real-bill's tool-search handling: set behind a proxy, not set direct.
    const coding = (list: StubCall[]): StubCall[] => list.filter((call) => call.prompt.startsWith("Some tests in this repository fail"));
    expect(coding(byUrl(null)).every((call) => call.env.ENABLE_TOOL_SEARCH === null)).toBe(true);
    expect(coding(byUrl(FAKE_MESH_URL)).every((call) => call.env.ENABLE_TOOL_SEARCH === "true")).toBe(true);
    expect(coding(passThrough).every((call) => call.env.ENABLE_TOOL_SEARCH === "true")).toBe(true);
    // A clean environment: nothing of this process's leaks into the child.
    for (const call of made) {
      expect(call.envKeys).not.toContain("SANDBOX_TEST_CANARY");
      expect(call.flags).toContain("--strict-mcp-config");
      expect(call.options["--setting-sources"]).toBe("");
      expect(call.cwd.startsWith(root)).toBe(true);
    }
    // Both phases of a run share one working folder path; each run has its own.
    const lean = made.filter((call) => call.prompt.includes("capital city of Australia"));
    expect(lean).toHaveLength(12);
    for (let index = 0; index < lean.length; index += 2) expect(lean[index]!.cwd).toBe(lean[index + 1]!.cwd);
    expect(new Set(lean.map((call) => call.cwd)).size).toBe(6);

    // The chat's seven steps are one session, chained with --resume.
    const firstChat = made.findIndex((call) => call.prompt.startsWith("Hi, my broadband"));
    const chain = made.slice(firstChat, firstChat + 7);
    expect(chain[0]!.options["--resume"]).toBeUndefined();
    expect(chain.slice(1).every((call) => call.options["--resume"] === `stub-session-${chain[0]!.n}`)).toBe(true);
    expect(chain.every((call) => typeof call.options["--system-prompt"] === "string" && call.options["--tools"] === "")).toBe(true);
    expect(coding(made)[0]!.options["--system-prompt"]).toBeUndefined();

    // Each path's content carries its own tag, the same for its first and repeat run and for every
    // step, and different from every other path's and round's: no path can read another's cache.
    const tagOf = (call: StubCall): string => /^Session tag: ([a-z ]+)\./.exec(call.options["--system-prompt"] ?? call.options["--append-system-prompt"] ?? "")?.[1] ?? "";
    expect(made.every((call) => tagOf(call).split(" ").length === 6)).toBe(true);
    const byFolder = new Map<string, Set<string>>();
    for (const call of made) byFolder.set(call.cwd, (byFolder.get(call.cwd) ?? new Set()).add(tagOf(call)));
    expect(byFolder.size).toBe(18); // 3 tasks x 3 paths x 2 rounds, each folder holding a first and a repeat run
    expect([...byFolder.values()].every((tags) => tags.size === 1)).toBe(true);
    expect(new Set([...byFolder.values()].map((tags) => [...tags][0])).size).toBe(18);
    // Claude Code's own prompt cannot be led by a tag, so there it is appended.
    expect(coding(made)[0]!.options["--append-system-prompt"]).toBe(tagLine(tagOf(coding(made)[0]!)));
    // Pinned off in this run, so every call carries the override.
    expect(made.every((call) => call.env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER === "off")).toBe(true);
    // The coding task is one session too: investigate, fix, verify.
    const firstCoding = made.findIndex((call) => call.prompt.startsWith("Some tests in this repository fail"));
    expect(made.slice(firstCoding + 1, firstCoding + 3).map((call) => call.options["--resume"])).toEqual(Array(2).fill(`stub-session-${made[firstCoding]!.n}`));
    const codingRow = rows.find((written) => written.task === "coding-fix")!;
    expect(codingRow).toMatchObject({ turns: 3, detail: "every test passes and the test files are unchanged" });

    // Everything it started is stopped and its folders are gone.
    expect(existsSync(root)).toBe(false);
    expect(cleanup.live.size).toBe(0);
    expect(cleanup.passThrough!.listening).toBe(false);
  }, 120_000);

  it("runs separate fresh sessions for the batch task and fails the grade on a wrong label", async () => {
    const plan = goodPlan() as { replies: Array<{ match: string; reply: string }> };
    const { claude, calls } = stub(plan);
    const cleanup = new Cleanup();
    try {
      await runSandbox(options(claude, { tasks: ["batch-classify"], paths: ["direct"] }), cleanup, fakeDeps());
    } finally { cleanup.run(); }
    const made = calls();
    expect(made).toHaveLength(10);
    expect(made.every((call) => call.options["--resume"] === undefined && call.flags.includes("--no-session-persistence"))).toBe(true);
    expect(made.every((call) => /^Session tag: [a-z ]+\.\n\n/.test(call.options["--system-prompt"]) && call.options["--system-prompt"].endsWith(CLASSIFY_INSTRUCTIONS))).toBe(true);
    expect((readRows(join(scratch, "out", "runs.jsonl")) as RunRow[]).map((written) => [written.pass, written.turns])).toEqual([[true, 5], [true, 5]]);

    // The same run with one label answered wrongly is a graded failure, not an error.
    const wrong = stub({ ...plan, replies: plan.replies.map((entry) => (entry.reply === "LEGAL_ESCALATION" ? { ...entry, reply: "BILLING" } : entry)) });
    const second = new Cleanup();
    try {
      await runSandbox(options(wrong.claude, { tasks: ["batch-classify"], paths: ["direct"], out: join(scratch, "out2") }), second, fakeDeps());
    } finally { second.run(); }
    const failed = readRows(join(scratch, "out2", "runs.jsonl")) as RunRow[];
    expect(failed.map((written) => [written.pass, written.error])).toEqual([[false, null], [false, null]]);
    expect(failed[0]!.detail).toContain("expected LEGAL_ESCALATION, got BILLING");
  }, 60_000);

  it("records a second model's tokens when a run used one", async () => {
    const { claude } = stub({ ...goodPlan(), secondModel: "claude-sonnet-5-5" });
    const cleanup = new Cleanup();
    try {
      await runSandbox(options(claude, { tasks: ["lean-control"], paths: ["direct"] }), cleanup, fakeDeps());
    } finally { cleanup.run(); }
    const [first] = readRows(join(scratch, "out", "runs.jsonl")) as RunRow[];
    expect(Object.keys(first!.usage)).toEqual(["claude-haiku-4-5", "claude-sonnet-5-5"]);
    expect(first!.usage["claude-sonnet-5-5"]).toMatchObject({ input: 7, output: 2 });
    expect(first!.costUsd).toBeCloseTo(first!.usage["claude-haiku-4-5"]!.usd! + first!.usage["claude-sonnet-5-5"]!.usd!, 12);
  }, 60_000);

  it("stops cleanly at the usage limit without --loop, and records it as a limit, not a failure", async () => {
    const { claude, calls } = stub({ ...goodPlan(), limitOnCalls: [2] });
    const cleanup = new Cleanup();
    const sleeps: number[] = [];
    let result;
    try {
      result = await runSandbox(
        options(claude, { tasks: ["lean-control"], paths: ["direct", "passthrough"] }),
        cleanup,
        fakeDeps({ now: () => new Date("2026-11-29T22:00:00Z"), sleep: async (ms: number) => { sleeps.push(ms); } }),
      );
    } finally { cleanup.run(); }
    expect(result).toMatchObject({ runs: 1, limits: 1, stopped: "limit" });
    expect(result.message).toContain("usage limit");
    expect(result.message).toContain("Nothing was recorded as a failure");
    expect(calls()).toHaveLength(2); // it did not try again
    expect(sleeps).toEqual([]);
    const rows = readRows(join(scratch, "out", "runs.jsonl"));
    expect(rows.map((written) => written.kind)).toEqual(["run", "limit"]);
    expect(rows[1]).toMatchObject({ kind: "limit", task: "lean-control", path: "direct", phase: "repeat", message: LIMIT_TEXT, resetsAt: "2026-11-30T01:00:00.000Z" });
    expect(rows.filter((written) => written.kind === "run" && !written.pass)).toEqual([]);
    expect(existsSync(cleanup.root!)).toBe(false);
  }, 60_000);

  it("with --loop, sleeps until the stated reset and then starts a new round", async () => {
    const { claude, calls } = stub({ ...goodPlan(), limitOnCalls: [2] });
    const cleanup = new Cleanup();
    const sleeps: number[] = [];
    const seen: Row[] = [];
    let result;
    try {
      result = await runSandbox(
        options(claude, { tasks: ["lean-control"], paths: ["direct"], loop: true }),
        cleanup,
        fakeDeps({
          now: () => new Date("2026-11-29T22:00:00Z"),
          sleep: async (ms: number) => { sleeps.push(ms); },
          onRow: (written: Row) => seen.push(written),
          // Stop once the round after the limit has recorded both its runs.
          stopRequested: () => seen.filter((written) => written.kind === "run").length >= 3,
        }),
      );
    } finally { cleanup.run(); }
    expect(sleeps).toEqual([3 * 60 * 60 * 1000 + 60_000]); // until 1am London, plus a minute
    expect(result).toMatchObject({ runs: 3, limits: 1, stopped: "requested" });
    expect(seen.map((written) => [written.kind, written.round.split("-").pop(), written.phase])).toEqual([
      ["run", "r1", "first"], ["limit", "r1", "repeat"], ["run", "r2", "first"], ["run", "r2", "repeat"],
    ]);
    expect(calls()).toHaveLength(4);
  }, 60_000);

  it("waits thirty minutes when the limit message gives no reset time", async () => {
    const { claude } = stub({ ...goodPlan(), limitOnCalls: [1], limitMessage: "You've hit your usage limit" });
    const cleanup = new Cleanup();
    const sleeps: number[] = [];
    const seen: Row[] = [];
    try {
      await runSandbox(
        options(claude, { tasks: ["lean-control"], paths: ["direct"], loop: true }),
        cleanup,
        fakeDeps({ sleep: async (ms: number) => { sleeps.push(ms); }, onRow: (written: Row) => seen.push(written), stopRequested: () => seen.length >= 2 }),
      );
    } finally { cleanup.run(); }
    expect(sleeps).toEqual([THIRTY_MINUTES_MS]);
    expect(seen[0]).toMatchObject({ kind: "limit", resetsAt: null });
  }, 60_000);

  it("stops instead of spending when run after run cannot complete", async () => {
    const cleanup = new Cleanup();
    let result;
    try {
      result = await runSandbox(
        options(join(scratch, "no-such-claude.mjs"), { tasks: ["lean-control"], paths: ["direct"], loop: true }),
        cleanup,
        fakeDeps(),
      );
    } finally { cleanup.run(); }
    expect(result).toMatchObject({ runs: 6, stopped: "errors" });
    const rows = readRows(join(scratch, "out", "runs.jsonl")) as RunRow[];
    expect(rows.every((written) => written.pass === false && written.error !== null && written.costUsd === null)).toBe(true);
  }, 60_000);
});

// ------------------------------------------- resumed sessions and totals

describe("a resumed call reports the session's running totals", () => {
  const t = (input: number, output: number, cacheRead = 0, cacheWrite5m = 0, cacheWrite1h = 0) => ({ input, output, cacheRead, cacheWrite5m, cacheWrite1h });

  it("keeps only the call's own tokens when the report is cumulative", () => {
    const afterOne = { m: t(10, 5, 0, 0, 100) };
    // Call two used 10 in, 5 out, read 100 and wrote 10: 125 tokens. The CLI reports one plus two.
    const afterTwo = { m: t(20, 10, 100, 0, 110) };
    expect(ownTokens(afterTwo, afterOne, 125)).toEqual({ m: t(10, 5, 100, 0, 10) });
    // A fresh session has nothing before it.
    expect(ownTokens(afterOne, null, 115)).toBe(afterOne);
  });

  it("leaves a per-call report alone", () => {
    const afterOne = { m: t(10, 5, 0, 0, 100) };
    const callTwo = { m: t(10, 5, 100, 0, 10) }; // 125 tokens, and the call itself says 125
    expect(ownTokens(callTwo, afterOne, 125)).toBe(callTwo);
  });

  it("handles a model that joins or sits out, and a call that does not say what it used", () => {
    const afterOne = { m: t(10, 5, 0, 0, 100) };
    // No top-level usage: cumulative if nothing went down. The main model did nothing new; a side model appeared.
    expect(ownTokens({ m: t(10, 5, 0, 0, 100), side: t(7, 2) }, afterOne, 0)).toEqual({ side: t(7, 2) });
    // Something went down, so it cannot be a running total.
    const lower = { m: t(4, 5, 0, 0, 100) };
    expect(ownTokens(lower, afterOne, 0)).toBe(lower);
  });

  it("reads both figures from the CLI's JSON", () => {
    const parsed = stepJson(
      { m: { inputTokens: 20, outputTokens: 10, cacheReadInputTokens: 100, cacheCreationInputTokens: 110, cacheCreationEphemeral5mInputTokens: 0, cacheCreationEphemeral1hInputTokens: 110 } },
      { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 } },
    );
    expect(callTotal(parsed)).toBe(125);
    expect(reportedTokens(parsed)).toEqual({ m: t(20, 10, 100, 0, 110) });
    expect(priceTokens({ m: t(1, 1) }, () => 3)).toEqual({ m: { ...t(1, 1), usd: 3 } });
    const outcome = readOutcome(JSON.stringify(parsed), "", false);
    expect(outcome).toMatchObject({ kind: "ok", callTokens: 125, tokens: { m: { input: 20 } } });
  });
});

// ---------------------------------------------------------------- capture

const REMINDER = "<system-reminder>\n<total_tokens>15000000 tokens left</total_tokens>\n</system-reminder>";

/** A request body shaped as Claude Code shapes it, with or without the token reminder. */
function requestBody(withReminder: boolean, prompt = "What is the capital city of Australia?"): Record<string, unknown> {
  return {
    model: "claude-haiku-4-5",
    max_tokens: 32000,
    stream: true,
    metadata: { user_id: "user_abc_account_1234" },
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.330.ec7; cc_entrypoint=sdk-cli;" },
      { type: "text", text: "You are a Claude agent.", cache_control: { type: "ephemeral", ttl: "1h" } },
      { type: "text", text: "You answer briefly.", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    tools: [{ name: "lookup", description: "Look something up.", input_schema: { type: "object" } }],
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>\n# Environment\n - Primary working directory: /home/someone/work\n</system-reminder>" },
        { type: "text", text: "<system-reminder>\nYou are powered by the model named Haiku 4.5.\n</system-reminder>" },
        ...(withReminder ? [{ type: "text", text: REMINDER }] : []),
        { type: "text", text: "<system-reminder>\nThe user's email address is someone@example.com.\n</system-reminder>" },
        { type: "text", text: prompt, cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
    }],
  };
}

const exchange = (body: Record<string, unknown>, session: string, response = ""): Exchange => ({
  method: "POST", url: "/v1/messages?beta=true",
  headers: { authorization: "Bearer sk-live-secret", "x-claude-code-session-id": session, "content-type": "application/json" },
  body: Buffer.from(JSON.stringify(body)), status: 200, responseHeaders: {}, response: Buffer.from(response),
});

describe("capture", () => {
  it("never writes a credential, the account email, the user id or the home folder", () => {
    expect(redactHeaders({ authorization: "Bearer abc", "x-api-key": "sk-1", cookie: "a=b", "anthropic-beta": "x", "x-claude-code-session-id": "s1" }))
      .toEqual({ authorization: "[redacted]", "x-api-key": "[redacted]", cookie: "[redacted]", "anthropic-beta": "x", "x-claude-code-session-id": "s1" });
    const who = { home: "/Users/pat", user: "pat" };
    expect(redactText("mail pat.smith+x@example.co.uk from /Users/pat/work", who)).toBe("mail [email] from [home]/work");
    expect(redactBody({ metadata: { user_id: "u-1" }, messages: [{ content: [{ text: "I am a@b.io" }] }], n: 3 }, who))
      .toEqual({ metadata: { user_id: "[redacted]" }, messages: [{ content: [{ text: "I am [email]" }] }], n: 3 });
  });

  it("hashes every unit that can sit before a cache mark, and notes the marks", () => {
    const digest = digestRequest(requestBody(true));
    expect(digest.system.map((unit) => unit.cacheControl)).toEqual([null, "ephemeral:1h", "ephemeral:1h"]);
    expect(digest.tools).toMatchObject({ count: 1, each: [{ name: "lookup" }] });
    expect(digest.messages[0]!.blocks).toHaveLength(5);
    expect(digest.messages[0]!.blocks[4]!.cacheControl).toBe("ephemeral:1h");

    const without = digestRequest(requestBody(false));
    // The same units hash the same; only the reminder is extra.
    expect(without.system).toEqual(digest.system);
    expect(without.tools.hash).toBe(digest.tools.hash);
    expect(without.messages[0]!.blocks.map((unit) => unit.hash)).toEqual(digest.messages[0]!.blocks.filter((_unit, index) => index !== 2).map((unit) => unit.hash));
    // The user id is not part of what is compared; a real setting is.
    expect(digestRequest({ ...requestBody(true), metadata: { user_id: "another" } }).rest).toBe(digest.rest);
    expect(digestRequest({ ...requestBody(true), max_tokens: 1 }).rest).not.toBe(digest.rest);
  });

  it("reads the usage a stream or a JSON answer reports, compressed or not", () => {
    const stream = [
      'event: message_start', 'data: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_read_input_tokens":6085,"cache_creation_input_tokens":39,"output_tokens":1}}}', "",
      'event: message_delta', 'data: {"type":"message_delta","usage":{"output_tokens":17}}', "",
    ].join("\n");
    expect(usageFromResponse(stream)).toEqual({ input: 3, output: 17, cacheRead: 6085, cacheWrite: 39 });
    expect(usageFromResponse('{"usage":{"input_tokens":5,"output_tokens":2}}')).toEqual({ input: 5, output: 2, cacheRead: 0, cacheWrite: 0 });
    expect(usageFromResponse("not an answer")).toBeNull();
    expect(usageFromResponse(responseText(zlib.gzipSync(stream), "gzip"))).toMatchObject({ cacheRead: 6085 });
    expect(usageFromResponse(responseText(zlib.brotliCompressSync(stream), "br"))).toMatchObject({ cacheRead: 6085 });
    expect(responseText(Buffer.from("garbage"), "gzip")).toBe("");
  });

  it("records what passes through, redacted, without changing a byte of it", async () => {
    // A local stand-in for the provider: it keeps what it was sent and answers with a stream.
    const received: Array<{ url: string; authorization: string | undefined; body: string }> = [];
    const upstream = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({ url: request.url ?? "", authorization: request.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
        const answer = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_read_input_tokens":0,"cache_creation_input_tokens":6085,"output_tokens":1}}}\n\n';
        response.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
        response.end(zlib.gzipSync(answer));
      });
    });
    const upstreamPort = await freePort();
    await new Promise<void>((done) => upstream.listen(upstreamPort, "127.0.0.1", () => done()));
    const dir = join(scratch, "capture");
    const port = await freePort();
    const pass = await startPassThrough(port, { upstream: { protocol: "http:", host: "127.0.0.1", port: upstreamPort }, onExchange: captureTo(dir, "passthrough", { home: "/home/someone", user: "someone" }) });
    const plainPort = await freePort();
    const plain = await startPassThrough(plainPort, { upstream: { protocol: "http:", host: "127.0.0.1", port: upstreamPort } });
    try {
      const sent = JSON.stringify(requestBody(true));
      const headers = { authorization: "Bearer sk-live-secret", "content-type": "application/json", "x-claude-code-session-id": "session-one" };
      const answer = await fetch(`http://127.0.0.1:${port}/v1/messages?beta=true`, { method: "POST", headers, body: sent });
      expect(await answer.text()).toContain("message_start"); // the answer came back intact
      await fetch(`http://127.0.0.1:${port}/api/hello`, { method: "GET" }); // not a model call: not recorded
      await fetch(`http://127.0.0.1:${plainPort}/v1/messages`, { method: "POST", headers, body: sent }); // no capture asked for

      // The provider got exactly what was sent, credential included, on both.
      expect(received.map((entry) => entry.url)).toEqual(["/v1/messages?beta=true", "/api/hello", "/v1/messages"]);
      expect(received[0]!.body).toBe(sent);
      expect(received[0]!.authorization).toBe("Bearer sk-live-secret");
      expect(received[2]!.body).toBe(sent);

      const index = readFileSync(join(dir, "index.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
      expect(index).toHaveLength(1);
      expect(index[0]).toMatchObject({ seq: 1, label: "passthrough", session: "session-one", status: 200, usage: { cacheWrite: 6085, cacheRead: 0 }, file: "passthrough-0001.json" });
      const saved = readFileSync(join(dir, "passthrough-0001.json"), "utf8");
      for (const secret of ["sk-live-secret", "someone@example.com", "user_abc_account_1234", "/home/someone"]) expect(saved).not.toContain(secret);
      expect(saved).toContain("[email]");
      expect(saved).toContain("<total_tokens>15000000 tokens left</total_tokens>");
      expect(JSON.parse(saved).headers.authorization).toBe("[redacted]");
      // Hashes are of the real bytes, so they still match a digest of what was sent.
      expect(index[0]!.digest).toEqual(digestRequest(requestBody(true)));
      expect(readdirSync(dir).sort()).toEqual(["index.jsonl", "passthrough-0001.json"]);
    } finally {
      for (const server of [pass, plain, upstream]) { server.close(); server.closeAllConnections(); }
    }
  });
});

describe("capture-diff", () => {
  /** Three sessions through one hop: with the reminder, without it, without it again. */
  function captured(): string {
    const dir = join(scratch, "sessions");
    const record = captureTo(dir, "passthrough", { home: "/home/someone", user: "someone" });
    record(exchange(requestBody(true), "aaaaaaaa-1"));
    record(exchange(requestBody(false), "bbbbbbbb-2"));
    record(exchange(requestBody(false), "cccccccc-3"));
    return dir;
  }

  it("finds the first unit at which two sessions part, and where the cache marks are around it", () => {
    const dir = captured();
    const [one, two, three] = readSessions(dir);
    expect(firstDifference(dir, two!, three!)).toBeNull();
    const difference = firstDifference(dir, one!, two!)!;
    expect(difference).toMatchObject({
      request: 1, where: "message 1 (user) block 3", kind: "only-a", chars: { b: null },
      nextMark: "message 1 (user) block 5", marksBefore: 2, text: { a: REMINDER, b: null },
    });
    // The other way round it is the second session's extra block.
    expect(firstDifference(dir, two!, one!)).toMatchObject({ kind: "only-b", where: "message 1 (user) block 3", text: { a: null, b: REMINDER } });
    // Claude Code's billing-header line changes with the prompt and the provider does not count it: stepped over.
    const header = requestBody(false) as { system: Array<{ text: string }> };
    header.system[0]!.text = "x-anthropic-billing-header: cc_version=2.1.330.9c5; cc_entrypoint=sdk-cli;";
    const again = captureTo(dir, "passthrough");
    again(exchange(header, "eeeeeeee-5"));
    expect(digestRequest(header).system[0]!.kind).toBe("billing-header");
    expect(firstDifference(dir, three!, readSessions(dir)[3]!)).toBeNull();
    // A changed block, rather than an extra one.
    const record = captureTo(dir, "passthrough");
    record(exchange(requestBody(false, "A different question?"), "dddddddd-4"));
    expect(firstDifference(dir, three!, readSessions(dir)[4]!)).toMatchObject({ kind: "changed", where: "message 1 (user) block 4", nextMark: "message 1 (user) block 4" });
  });

  it("says it in words", () => {
    const text = captureDiff(captured());
    expect(text).toContain("3 sessions in");
    expect(text).toContain("session 1 against session 2 (passthrough): they part at request 1, message 1 (user) block 3.");
    expect(text).toContain("Session 1 has a block here that the other does not");
    expect(text).toContain("<total_tokens>15000000 tokens left</total_tokens>");
    expect(text).toContain("It sits before the cache mark on message 1 (user) block 5, with 2 marks ahead of it");
    expect(text).toContain("session 2 against session 3 (passthrough): identical, 1 request.");
    expect(captureDiff(captured(), [3, 2])).toContain("session 3 against session 2 (passthrough): identical");
    expect(() => captureDiff(join(scratch, "nothing-here"))).toThrow(/No capture found/);
  });
});

// ------------------------------------------------------------ cache state

describe("cache state is not a saving", () => {
  /** Per million tokens: input 1, output 5, cache read 0.1, 5m write 1.25, 1h write 2. */
  const price = (_id: string, t: { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }): number =>
    (t.input + t.output * 5 + t.cacheRead * 0.1 + t.cacheWrite5m * 1.25 + t.cacheWrite1h * 2) / 1e6;
  const run = (path: PathName, round: string, cacheRead: number, cacheWrite1h: number, over: Partial<RunRow> = {}): RunRow => {
    const tokens = { input: 15, output: 300, cacheRead, cacheWrite5m: 0, cacheWrite1h };
    const usd = price("claude-haiku-4-5", tokens);
    // Under the real model's name: the report prices the moved tokens from MESH's published list.
    return row({ path, round, costUsd: usd, usage: { "claude-haiku-4-5": { ...tokens, usd } }, ...over });
  };

  it("recognises a pair where one run wrote what the other read", () => {
    // The tool-heavy pair that was reported as a 25% saving: MESH read 836 tokens the pass-through wrote.
    const mesh = run("mesh", "r1", 36267, 521);
    const other = run("passthrough", "r1", 35431, 1356);
    expect(cacheStateDiffers(mesh, other, price)).toBe("mesh-warm");
    expect(cacheStateDiffers(other, mesh, price)).toBe("mesh-cold");
    // The document pair: 113k written on one side, read on the other.
    expect(cacheStateDiffers(run("mesh", "r1", 282436, 232), run("passthrough", "r1", 169518, 113140), price)).toBe("mesh-warm");
  });

  it("does not mistake other differences for it", () => {
    // Ordinary run-to-run wobble: a few more written AND a few more read.
    expect(cacheStateDiffers(run("mesh", "r1", 35490, 1388), run("passthrough", "r1", 35431, 1356), price)).toBeNull();
    // A lever that removes tokens lowers both reads and writes.
    expect(cacheStateDiffers(run("mesh", "r1", 30000, 1000), run("passthrough", "r1", 35000, 1300), price)).toBeNull();
    // Tokens moved, but too few to matter to the cost of a large run.
    expect(cacheStateDiffers(run("mesh", "r1", 1_000_100, 60_000), run("passthrough", "r1", 1_000_000, 60_100), price)).toBeNull();
    // Identical runs.
    expect(cacheStateDiffers(run("mesh", "r1", 100, 100), run("passthrough", "r1", 100, 100), price)).toBeNull();
  });

  it("sets such pairs aside from the median and counts which side was warm", () => {
    const rows = [
      run("passthrough", "r1", 35431, 1356), run("mesh", "r1", 36267, 521),   // MESH warm: set aside
      run("passthrough", "r2", 36267, 521), run("mesh", "r2", 35431, 1356),   // MESH cold: set aside
      run("passthrough", "r3", 35431, 1356), run("mesh", "r3", 35431, 1356),  // like for like: 0%
      run("passthrough", "r4", 35431, 1356), run("mesh", "r4", 35000, 1340),  // like for like: a little cheaper
    ];
    const result = compare(rows, "passthrough", price);
    expect(result).toMatchObject({ pairs: 2, setAside: 2, meshWarm: 1, meshCold: 1 });
    expect(result.medianPercent!).toBeGreaterThan(-1);
    expect(result.medianPercent!).toBeLessThan(0);
    // Without the rule the two chance pairs would have swung the figure by 20% either way.
    const naive = [rows[1]!, rows[3]!].map((mesh, index) => ((mesh.costUsd! - rows[index * 2]!.costUsd!) / rows[index * 2]!.costUsd!) * 100);
    expect(Math.min(...naive)).toBeLessThan(-15);
    expect(Math.max(...naive)).toBeGreaterThan(15);
  });

  it("shows cache tokens beside cost, the pairs set aside, and what MESH's ledger says acted", () => {
    const rows: Row[] = [
      run("direct", "r1", 35431, 1356), run("passthrough", "r1", 35431, 1356),
      run("mesh", "r1", 36267, 521, { meshLedger: { requests: 4, levers: {} } }),
      run("direct", "r2", 35431, 1356), run("passthrough", "r2", 35431, 1356),
      run("mesh", "r2", 35431, 1356, { meshLedger: { requests: 4, levers: { "tool-schema-compaction": 3 } } }),
    ];
    const [report] = buildReports(rows);
    const item = report!.repeat.workloads[0]!;
    expect(item.paths.mesh).toMatchObject({ medianCacheRead: 35849, medianCacheWrite: 938.5 });
    expect(item).toMatchObject({ meshRequests: 8, meshLevers: { "tool-schema-compaction": 3 } });
    const text = renderReport(report!);
    expect(text).toMatch(/path\s+runs\s+priced\s+median cost\s+cache read\s+cache write\s+passed/);
    expect(text).toMatch(/pass-through\s+2\s+2\s+\$\S+\s+35,431\s+1,356\s+2\/2/);
    expect(text).toContain("1 pair set aside, cache state differs (MESH the warm side in 1, the cold side in 0)");
    expect(text).toContain("MESH levers that acted     tool-schema-compaction on 3, of 8 requests (from MESH's ledger)");
    expect(text).toContain("that difference is cache state, not a saving");
    // With every pair set aside there is no figure to print, and it says why.
    const onlyChance = renderReport(buildReports(rows.slice(0, 3))[0]!);
    expect(onlyChance).toContain("no like-for-like pairs yet; 1 pair set aside, cache state differs");
    expect(renderReport(buildReports(rows.slice(0, 2))[0]!)).not.toContain("MESH levers that acted");
  });

  it("keeps runs taken under different conditions apart, and does not read rows from before the fix", () => {
    const pinned = { tokenReminder: "off" as const, cacheTag: true };
    const rows: Row[] = [...round("r1", 1, -1), ...round("r2", 1, -1, { conditions: pinned })];
    const reports = buildReports(rows);
    expect(reports.map((report) => report.conditions.tokenReminder)).toEqual(["natural", "off"]);
    expect(renderReport(reports[0]!)).toContain("token reminder left as each path has it; one settling call at each change of path");
    expect(renderReport(reports[0]!)).toContain("no path read a cache another path wrote");
    expect(renderReport(reports[1]!)).toContain("token reminder pinned off on every path");
    expect(renderReport(buildReports(round("r1", 1, -1, { conditions: { tokenReminder: "natural", cacheTag: false } }))[0]!)).toContain("Paths were NOT tagged");

    const file = join(scratch, "runs.jsonl");
    const old = { ...row({ path: "direct", round: "r0", costUsd: 9 }), schema: 1 };
    writeFileSync(file, `${JSON.stringify(old)}\n${JSON.stringify(row({ path: "direct", round: "r1", costUsd: 1 }))}\n`);
    expect(readRunsFile(file)).toMatchObject({ older: 1, rows: [{ round: "r1" }] });
    expect(reportText(scratch, {}, false)).toContain("1 earlier row in the file was not read");
    expect(JSON.parse(reportText(scratch, {}, true))).toMatchObject({ olderRowsNotRead: 1, reports: [{ runs: 1 }] });
  });
});

// ----------------------------------------------------- settling and tags

describe("settling a path and tagging its content", () => {
  const plan = { replies: [{ match: "capital city of Australia", reply: "Canberra" }] };

  it("makes one throwaway call at each change of path, and records none of them", async () => {
    const { claude, calls } = stub(plan);
    const cleanup = new Cleanup();
    let result;
    try {
      result = await runSandbox(options(claude, { tasks: ["lean-control"], paths: ["direct", "passthrough"], rounds: 2, tokenReminder: "natural" }), cleanup, fakeDeps());
    } finally { cleanup.run(); }
    expect(result.runs).toBe(8);
    const made = calls();
    const kind = (call: StubCall): string => `${call.prompt.startsWith(SETTLE_STEP.prompt) ? "settle" : "run"}:${call.env.ANTHROPIC_BASE_URL === null ? "direct" : "proxied"}`;
    // Round 1 goes direct then pass-through; round 2 pass-through then direct, so its first path needs no settling.
    expect(made.map(kind)).toEqual([
      "settle:direct", "run:direct", "run:direct", "settle:proxied", "run:proxied", "run:proxied",
      "run:proxied", "run:proxied", "settle:direct", "run:direct", "run:direct",
    ]);
    // The reminder is left to Claude Code, and the settling call carries no tag.
    expect(made.every((call) => call.env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER === null)).toBe(true);
    expect(made.filter((call) => kind(call).startsWith("settle")).every((call) => call.options["--system-prompt"] === "You reply with one word." && call.flags.includes("--no-session-persistence"))).toBe(true);
    const rows = readRows(join(scratch, "out", "runs.jsonl")) as RunRow[];
    expect(rows).toHaveLength(8);
    expect(rows.every((written) => written.conditions.tokenReminder === "natural" && written.turns === 1)).toBe(true);
  }, 60_000);

  it("treats the usage limit on a settling call as the limit, not as a failed run", async () => {
    const { claude, calls } = stub({ ...plan, limitOnCalls: [1] });
    const cleanup = new Cleanup();
    let result;
    try {
      result = await runSandbox(options(claude, { tasks: ["lean-control"], paths: ["direct"], tokenReminder: "natural" }), cleanup, fakeDeps());
    } finally { cleanup.run(); }
    expect(result).toMatchObject({ runs: 0, limits: 1, stopped: "limit" });
    expect(calls()).toHaveLength(1);
    expect(readRows(join(scratch, "out", "runs.jsonl")).map((written) => [written.kind, written.phase])).toEqual([["limit", "first"]]);
  }, 60_000);

  it("can be told to share the cache as before: no tag anywhere", async () => {
    const { claude, calls } = stub(plan);
    const cleanup = new Cleanup();
    try {
      await runSandbox(options(claude, { tasks: ["lean-control"], paths: ["direct"], sharedCache: true }), cleanup, fakeDeps());
    } finally { cleanup.run(); }
    expect(calls().every((call) => call.options["--system-prompt"] === "You answer in as few words as possible.")).toBe(true);
    expect((readRows(join(scratch, "out", "runs.jsonl")) as RunRow[]).every((written) => written.conditions.cacheTag === false)).toBe(true);
  }, 60_000);

  it("builds a tag of six common words, and leads the task's own content with it", () => {
    let next = 0;
    expect(newTag(() => next++)).toBe("amber birch cedar delta ember flint");
    expect(newTag().split(" ")).toHaveLength(6);
    expect(newTag()).toMatch(/^[a-z]+( [a-z]+){5}$/);
    const tagged = claudeArgs({ model: "m", workdir: "/w", step: leanControl.steps[0]!, resume: null, persistSession: false, tag: "amber birch cedar delta ember flint" });
    expect(tagged[tagged.indexOf("--system-prompt") + 1]).toBe("Session tag: amber birch cedar delta ember flint.\n\nYou answer in as few words as possible.");
    const coding = claudeArgs({ model: "m", workdir: "/w", step: codingFix.steps[0]!, resume: null, persistSession: true, tag: "x y" });
    expect(coding[coding.indexOf("--append-system-prompt") + 1]).toBe(tagLine("x y"));
    expect(coding).not.toContain("--system-prompt");
  });

  it("puts the tag into the tool definitions, which the provider's cache reads first", () => {
    const folder = workdir("tagged-tools");
    toolHeavy.setup(folder, { tag: "amber birch cedar delta ember flint" });
    const config = JSON.parse(readFileSync(join(folder, "mcp.json"), "utf8")) as { mcpServers: { ops: { args: string[] } } };
    expect(config.mcpServers.ops.args.slice(-2)).toEqual(["--tag", "amber birch cedar delta ember flint"]);
    const list = (args: string[]): Array<{ name: string; description: string }> =>
      JSON.parse(spawnSync(process.execPath, [SERVER, "--list", ...args], { encoding: "utf8" }).stdout) as Array<{ name: string; description: string }>;
    const tagged = list(["--tag", "amber birch cedar delta ember flint"]);
    expect(tagged.every((tool) => tool.description.startsWith(`${tagLine("amber birch cedar delta ember flint")}\n\n`))).toBe(true);
    // Without a tag the definitions are as before.
    expect(list([]).every((tool) => !tool.description.includes("Session tag"))).toBe(true);
    const plainFolder = workdir("plain-tools");
    toolHeavy.setup(plainFolder);
    expect(readFileSync(join(plainFolder, "mcp.json"), "utf8")).not.toContain("--tag");
  });
});

describe("MESH's ledger", () => {
  it("counts the requests and the levers that acted, from a given line on", () => {
    const dir = workdir("ledger");
    expect(readLedger(dir)).toEqual({ lines: 0, requests: 0, levers: {} });
    writeFileSync(join(dir, "proxy-anthropic.jsonl"), [
      JSON.stringify({ event: { status: "succeeded", levers: [] } }),
      JSON.stringify({ event: { status: "succeeded", levers: [{ leverId: "tool-schema-compaction", savedUsd: 0.1 }] } }),
      JSON.stringify({ status: "succeeded", levers: [{ leverId: "tool-schema-compaction" }, { leverId: "cache-prefix-repair" }] }),
      "",
    ].join("\n"));
    expect(readLedger(dir)).toEqual({ lines: 3, requests: 3, levers: { "tool-schema-compaction": 2, "cache-prefix-repair": 1 } });
    expect(readLedger(dir, 2)).toEqual({ lines: 3, requests: 1, levers: { "tool-schema-compaction": 1, "cache-prefix-repair": 1 } });
    expect(readLedger(dir, 3)).toEqual({ lines: 3, requests: 0, levers: {} });
  });

  it("is attached to runs on the mesh path only", async () => {
    const { claude } = stub({ replies: [{ match: "capital city of Australia", reply: "Canberra" }] });
    const ledgerDir = workdir("mesh-ledger");
    writeFileSync(join(ledgerDir, "proxy-anthropic.jsonl"), `${JSON.stringify({ event: { levers: [{ leverId: "earlier" }] } })}\n`);
    const cleanup = new Cleanup();
    try {
      await runSandbox(
        options(claude, { tasks: ["lean-control"], paths: ["direct", "mesh"] }), cleanup,
        fakeDeps({ startMesh: async () => ({ url: FAKE_MESH_URL, stop: () => {}, healthy: async () => true, ledgerDir }) }),
      );
    } finally { cleanup.run(); }
    const rows = readRows(join(scratch, "out", "runs.jsonl")) as RunRow[];
    expect(rows.filter((written) => written.path === "direct").every((written) => written.meshLedger === undefined)).toBe(true);
    // Nothing was added to the ledger during these runs, and what was there before is not counted.
    expect(rows.filter((written) => written.path === "mesh").map((written) => written.meshLedger)).toEqual([{ requests: 0, levers: {} }, { requests: 0, levers: {} }]);
  }, 60_000);
});

describe("MESH with a lever switched on (mesh+<lever>)", () => {
  it("names real levers only, and writes the default policy plus those levers", () => {
    expect(isVariantPath("mesh+cache-ttl-1h")).toBe(true);
    expect(isVariantPath("mesh")).toBe(false);
    expect(isVariantPath("mesh+")).toBe(false);
    expect(variantLevers("mesh+cache-ttl-1h+tool-result-json-compaction")).toEqual(["cache-ttl-1h", "tool-result-json-compaction"]);
    expect(() => variantLevers("mesh+make-it-cheaper")).toThrow(/no lever called make-it-cheaper/);
    expect(() => variantLevers("mesh+output-cap")).toThrow(/needs parameters/);
    expect(() => variantLevers("mesh+cache-prefix-repair")).toThrow(/already in the default policy/);
    expect(() => parseRunnerArgs(["--paths", "mesh+nope"])).toThrow(/no lever called nope/);
    expect(parseRunnerArgs(["--paths", "passthrough,mesh,mesh+cache-ttl-1h"]).paths).toEqual(["passthrough", "mesh", "mesh+cache-ttl-1h"]);

    const policy = variantPolicy(["cache-ttl-1h"], "2026-11-30T00:00:00.000Z");
    expect(policy.levers.map((lever) => lever.lever)).toEqual(["tool-schema-compaction", "duplicate-context-removal", "cache-prefix-repair", "cache-ttl-1h"]);
    // Written as lossless so MESH's gate does not withhold it: the sandbox's graders are the judge here.
    expect(policy.levers.at(-1)).toEqual({ lever: "cache-ttl-1h", class: "lossless" });
  });

  it("carries a lever's numeric parameters after @", () => {
    const path = "mesh+tool-schema-description-trim@maximumDescriptionTokens=100";
    expect(variantLevers(path)).toEqual(["tool-schema-description-trim@maximumDescriptionTokens=100"]);
    expect(variantPolicy(variantLevers(path), "2026-12-01T00:00:00.000Z").levers.at(-1))
      .toEqual({ lever: "tool-schema-description-trim", class: "lossless", params: { maximumDescriptionTokens: 100 } });
    expect(parseRunnerArgs(["--paths", `passthrough,${path}`]).paths).toEqual(["passthrough", path]);
    expect(() => variantLevers("mesh+tool-schema-description-trim@maximumDescriptionTokens")).toThrow(/name=number/);
    expect(() => variantLevers("mesh+tool-schema-description-trim@maximumDescriptionTokens=lots")).toThrow(/name=number/);
    expect(() => variantLevers("mesh+nope@x=1")).toThrow(/no lever called nope/);
  });

  it("carries a list of names after @, joined by colons", () => {
    const trim = "mesh+tool-schema-description-trim@tools=Agent:Workflow";
    expect(variantPolicy(variantLevers(trim), "2026-12-02T00:00:00.000Z").levers.at(-1))
      .toEqual({ lever: "tool-schema-description-trim", class: "lossless", params: { tools: ["Agent", "Workflow"] } });
    // The lever that needs a list can now be given one; a single name ends with a colon.
    const drop = "mesh+unused-tool-removal@tools=Agent:";
    expect(variantPolicy(variantLevers(drop), "2026-12-02T00:00:00.000Z").levers.at(-1))
      .toEqual({ lever: "unused-tool-removal", class: "lossless", params: { tools: ["Agent"] } });
    expect(() => variantLevers("mesh+unused-tool-removal")).toThrow(/needs parameters/);
    expect(() => variantLevers("mesh+unused-tool-removal@tools=:")).toThrow(/name=number or name=first:second/);
    expect(parseRunnerArgs(["--paths", `passthrough,${trim},${drop}`]).paths).toEqual(["passthrough", trim, drop]);
  });

  it("is never started against this machine's own policy", async () => {
    await expect(startMesh({ kind: "installed" }, join(scratch, "ledger"), new Set(), undefined, ["cache-ttl-1h"])).rejects.toThrow(/cannot be used with --installed/);
  });

  it("is a second MESH with its own ledger, compared with the pass-through and with default MESH", async () => {
    const { claude } = stub({ replies: [{ match: "capital city of Australia", reply: "Canberra" }] });
    const started: Array<{ ledgerDir: string; levers: string[] | undefined }> = [];
    const cleanup = new Cleanup();
    try {
      await runSandbox(
        options(claude, { tasks: ["lean-control"], paths: ["passthrough", "mesh", "mesh+cache-ttl-1h"] }), cleanup,
        fakeDeps({
          startMesh: async (_target, ledgerDir, _live, _upstream, levers) => {
            started.push({ ledgerDir, levers });
            mkdirSync(ledgerDir, { recursive: true });
            return { url: FAKE_MESH_URL, stop: () => {}, healthy: async () => true, ledgerDir };
          },
        }),
      );
    } finally { cleanup.run(); }
    expect(started.map((one) => one.levers)).toEqual([undefined, ["cache-ttl-1h"]]);
    expect(started[0]!.ledgerDir).not.toBe(started[1]!.ledgerDir);
    const rows = readRows(join(scratch, "out", "runs.jsonl")) as RunRow[];
    expect(rows.filter((written) => written.path === "mesh+cache-ttl-1h").map((written) => written.meshLedger)).toEqual([{ requests: 0, levers: {} }, { requests: 0, levers: {} }]);
    expect(rows.every((written) => written.rival === undefined)).toBe(true);
    const text = buildReports(rows).map((report) => renderReport(report)).join("\n");
    expect(text).toContain("mesh+cache-ttl-1h against pass-through");
    expect(text).toContain("mesh+cache-ttl-1h against mesh");
  }, 60_000);
});

describe("the pass-through when the provider's connection fails", () => {
  it("cuts the client off instead of throwing when the failure comes after the reply has started", async () => {
    // A provider that starts a streamed reply and then drops the connection.
    const upstream = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("event: message_start\n\n");
      setTimeout(() => response.socket?.destroy(), 30);
    });
    const upstreamPort = await freePort();
    await new Promise<void>((done) => upstream.listen(upstreamPort, "127.0.0.1", () => done()));
    const port = await freePort();
    const pass = await startPassThrough(port, { upstream: { protocol: "http:", host: "127.0.0.1", port: upstreamPort } });
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => { uncaught.push(error); };
    process.on("uncaughtException", onUncaught);
    try {
      const outcome = await new Promise<string>((done) => {
        const request = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1/messages" }, (reply) => {
          reply.on("data", () => {});
          reply.on("end", () => done("ended"));
          reply.on("error", () => done("cut off"));
          reply.on("aborted", () => done("cut off"));
        });
        request.on("error", () => done("cut off"));
        request.end("{}");
      });
      await new Promise((done) => setTimeout(done, 50));
      expect(outcome).toBe("cut off");
      expect(uncaught).toEqual([]);
      // And it still answers the next request: a dead provider before any reply is a plain 502.
      upstream.close();
      upstream.closeAllConnections();
      const status = await new Promise<number>((done) => {
        http.get({ host: "127.0.0.1", port, path: "/v1/models" }, (reply) => { reply.resume(); done(reply.statusCode ?? 0); }).on("error", () => done(-1));
      });
      expect(status).toBe(502);
    } finally {
      process.off("uncaughtException", onUncaught);
      pass.close();
      pass.closeAllConnections();
      upstream.close();
    }
  });
});

describe("MESH with what Theo chooses (mesh+theo)", () => {
  const trim = "tool-schema-description-trim";
  const onTrial = { lever: trim, class: "lossy" as const, params: { toolIds: ["hash-of-an-unused-tool"] }, trial: { startedAt: "2026-12-03T00:00:00.000Z", minimumRequests: 50, baseline: { retryRate: 0, failureRate: 0 } } };

  it("lets him watch unrecorded passes, accepts the trial he offers, and has him judge it after each round", async () => {
    const { claude, calls } = stub({ replies: [{ match: "capital city of Australia", reply: "Canberra" }] });
    const started: Array<{ ledgerDir: string; levers: string[] | undefined }> = [];
    const asked: string[] = [];
    const judged: string[] = [];
    const logged: string[] = [];
    const cleanup = new Cleanup();
    try {
      await runSandbox(
        options(claude, { tasks: ["lean-control"], paths: ["passthrough", "mesh+theo"], rounds: 2 }), cleanup,
        fakeDeps({
          log: (line) => { logged.push(line); },
          startMesh: async (_target, ledgerDir, _live, _upstream, levers) => {
            started.push({ ledgerDir, levers });
            mkdirSync(ledgerDir, { recursive: true });
            return { url: FAKE_MESH_URL, stop: () => {}, healthy: async () => true, ledgerDir };
          },
          theoChoose: async (ledgerDir) => {
            asked.push(ledgerDir);
            return {
              report: "Theo — sandbox (autonomy: recommend)\nTOOLS: 14 sent, 4 called",
              queue: [{ lever: trim, rationale: "10 of 14 tools were never called", params: onTrial.params }],
              offers: [{ lever: trim, message: `${trim}: I would prove it on your live traffic. Start the trial?` }],
              applied: [onTrial],
            };
          },
          theoJudge: async (ledgerDir) => {
            judged.push(ledgerDir);
            return judged.length === 1
              ? { report: `ON TRIAL: ${trim}, 22 of 50 requests watched.`, outcomes: [], onTrial: [trim] }
              : { report: `TRIAL PASSED: ${trim} kept after 51 requests, about 11.0% saved, retries and failures not up. Not billed.`, outcomes: [{ kind: "trial-passed", lever: trim, requests: 51, savingPercent: 11 }], onTrial: [] };
          },
        }),
      );
    } finally { cleanup.run(); }

    // His MESH starts on the default policy; he is asked once, and judges once after each round.
    expect(started.map((one) => one.levers)).toEqual([[]]);
    expect(asked).toEqual([started[0]!.ledgerDir]);
    expect(judged).toEqual([started[0]!.ledgerDir, started[0]!.ledgerDir]);
    // One watching call, then two rounds of two paths in two phases. Only the eight measured runs are recorded.
    expect(calls()).toHaveLength(1 + 8);
    const rows = readRows(join(scratch, "out", "runs.jsonl")) as RunRow[];
    expect(rows.filter((row) => row.path === "mesh+theo")).toHaveLength(4);
    expect(rows.filter((row) => row.path === "passthrough")).toHaveLength(4);
    const text = logged.join("\n");
    expect(text).toContain("theo: watching one pass of lean-control before choosing (not recorded)");
    expect(text).toContain("theo: offered a live trial, accepted here as a user would:");
    expect(text).toContain(`theo: on trial in his MESH for the measured rounds: ${trim}`);
    expect(text).toContain(`theo after r1: ON TRIAL: ${trim}, 22 of 50 requests watched.`);
    expect(text).toContain(`theo after r2: TRIAL PASSED: ${trim} kept after 51 requests`);
    const kept = readFileSync(join(scratch, "out", "theo-choices.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(kept.at(-2)).toMatchObject({ watched: 1, incomplete: 0, applied: [onTrial] });
    expect(kept.at(-1)).toMatchObject({ afterRound: 2, outcomes: [{ kind: "trial-passed", lever: trim }], onTrial: [] });
    expect(buildReports(rows).map((report) => renderReport(report)).join("\n")).toContain("mesh+theo against pass-through");
  }, 60_000);

  it("watches as many passes as asked, and says plainly when he offered nothing", async () => {
    const { claude, calls } = stub({ replies: [{ match: "capital city of Australia", reply: "Canberra" }] });
    const logged: string[] = [];
    const cleanup = new Cleanup();
    try {
      await runSandbox(
        options(claude, { tasks: ["lean-control"], paths: ["passthrough", "mesh+theo"], theoPasses: 3 }), cleanup,
        fakeDeps({
          log: (line) => { logged.push(line); },
          startMesh: async (_target, ledgerDir) => { mkdirSync(ledgerDir, { recursive: true }); return { url: FAKE_MESH_URL, stop: () => {}, healthy: async () => true, ledgerDir }; },
          theoChoose: async () => ({ report: "Theo — sandbox", queue: [{ lever: "output-effort-low", rationale: "generic" }], offers: [], applied: [] }),
          theoJudge: async () => ({ report: "Theo — sandbox", outcomes: [], onTrial: [] }),
        }),
      );
    } finally { cleanup.run(); }
    expect(calls()).toHaveLength(3 + 4); // three watching calls, then two paths in two phases
    const text = logged.join("\n");
    expect(text).toContain("theo: watching 3 passes of lean-control before choosing (not recorded)");
    expect(text).toContain("theo: WARNING he offered nothing that could be tried");
    expect(text).toContain("its figures say nothing about Theo");
    expect(parseRunnerArgs(["--theo-passes", "2"]).theoPasses).toBe(2);
    expect(() => parseRunnerArgs(["--theo-passes", "0"])).toThrow();
    expect(parseRunnerArgs(["--paths", "passthrough,mesh+theo"]).paths).toEqual(["passthrough", "mesh+theo"]);
    expect(THEO_PATH).toBe("mesh+theo");
  }, 60_000);

  it("drives the product's own flow: Theo offers, `mesh theo --accept` runs, the policy holds the trim on trial", async () => {
    // What a sandbox MESH leaves behind after an agent that sends three tools and calls one: a key and a feature spool.
    const root = workdir("theo-flow");
    const ledgerDir = join(root, "ledger");
    mkdirSync(join(meshHomeFor(ledgerDir), ".mesh"), { recursive: true });
    mkdirSync(ledgerDir, { recursive: true });
    const key = "the-key-this-mesh-wrote";
    writeFileSync(join(root, "blind.key"), `${key}\n`);
    writeFileSync(policyPathFor(ledgerDir), `${JSON.stringify(variantPolicy([], "2026-12-03T00:00:00.000Z"), null, 2)}\n`);
    const tools = [
      { name: "run_shell", description: "Run a command. Never force a push. ".repeat(60), input_schema: { type: "object" } },
      { name: "start_subagent", description: "Start another agent to work in parallel. ".repeat(60), input_schema: { type: "object" } },
      { name: "schedule_wakeup", description: "Wake later to check on something. ".repeat(30), input_schema: { type: "object" } },
    ];
    const lines = Array.from({ length: 24 }, (_, turn) => JSON.stringify({
      requestId: `r${turn}`, applicationId: "proxy", timestamp: "2026-12-03T10:00:00.000Z",
      features: extractBlindFeatures({
        model: "claude-haiku-4-5", system: "You are a coding agent.", tools,
        messages: [
          { role: "user", content: "Fix the failing test." },
          ...Array.from({ length: turn }, (_unused, index) => [
            { role: "assistant", content: [{ type: "tool_use", id: `t${index}`, name: "run_shell", input: { command: "npm test" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: `t${index}`, content: "1 failing" }] },
          ]).flat(),
        ],
      }, { hmacKey: key }),
    }));
    writeFileSync(join(ledgerDir, "proxy-anthropic.features.jsonl"), `${lines.join("\n")}\n`);

    const choice = await theoChoose(ledgerDir);
    expect(choice.queue.map((candidate) => candidate.lever)).toContain(trim);
    expect(choice.offers).toHaveLength(1);
    expect(choice.offers[0]!.message).toContain("I cannot prove this by replay without a provider key");
    const ids = [blindToolId("start_subagent", key), blindToolId("schedule_wakeup", key)].sort();
    expect(choice.applied).toHaveLength(1);
    expect(choice.applied[0]).toMatchObject({ lever: trim, class: "lossy", params: { toolIds: ids }, trial: { minimumRequests: 50 } });
    expect(choice.applied[0]!.gate).toBeUndefined();
    // The file his MESH hot-reloads now holds it, on trial, beside the defaults.
    const policy = JSON.parse(readFileSync(policyPathFor(ledgerDir), "utf8")) as { default: { levers: Array<{ lever: string; trial?: unknown; gate?: unknown }> } };
    const written = policy.default.levers.find((lever) => lever.lever === trim)!;
    expect(written.trial).toBeDefined();
    expect(written.gate).toBeUndefined();
    // With no traffic since, a later cycle judges nothing: the trial is still running.
    const verdict = await theoJudge(ledgerDir);
    expect(verdict.outcomes).toEqual([]);
    expect(verdict.onTrial).toEqual([trim]);
  });
});

describe("a naive agent (--naive-agent)", () => {
  it("takes every cache mark out of a request and nothing else", () => {
    const body = {
      model: "claude-haiku-4-5", max_tokens: 10, cache_control: { type: "ephemeral" },
      system: [{ type: "text", text: "You are terse.", cache_control: { type: "ephemeral", ttl: "1h" } }],
      tools: [{ name: "look", description: "Look.", input_schema: { type: "object", properties: { cache_control: { type: "string" } } }, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }, { type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }] }] }],
      metadata: { cache_control: "not a mark: metadata is left alone" },
    };
    const { body: out, removed } = stripCacheMarks(body) as { body: typeof body; removed: number };
    // The tool's own schema happens to have a property of that name; it is under `tools`, so it goes too.
    expect(removed).toBe(6);
    expect(JSON.stringify(out.system) + JSON.stringify(out.messages)).not.toContain("cache_control");
    expect(out.system[0]!.text).toBe("You are terse.");
    expect(out.messages[0]!.content[0]).toEqual({ type: "text", text: "hi" });
    expect(out.metadata).toEqual(body.metadata);
    expect(out.model).toBe("claude-haiku-4-5");
    expect(stripCacheMarks("text")).toEqual({ body: "text", removed: 0 });
  });

  it("sits in front of a path: marks out, headers and everything else through", async () => {
    const seen: Array<{ url: string; auth: string | undefined; body: string }> = [];
    const behind = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({ url: request.url ?? "", auth: request.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{\"ok\":true}");
      });
    });
    const port = await freePort();
    await new Promise<void>((done) => behind.listen(port, "127.0.0.1", () => done()));
    const front = await startNaiveFront(await freePort(), () => `http://127.0.0.1:${port}`);
    try {
      const sent = { model: "m", system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] };
      const answer = await fetch(`${front.url}/v1/messages?beta=true`, { method: "POST", headers: { authorization: "Bearer login", "content-type": "application/json" }, body: JSON.stringify(sent) });
      expect(await answer.json()).toEqual({ ok: true });
      await fetch(`${front.url}/v1/models`, { headers: { authorization: "Bearer login" } });
      expect(seen.map((one) => one.url)).toEqual(["/v1/messages?beta=true", "/v1/models"]);
      expect(seen.every((one) => one.auth === "Bearer login")).toBe(true);
      expect(JSON.parse(seen[0]!.body)).toEqual({ model: "m", system: [{ type: "text", text: "s" }], messages: [{ role: "user", content: "hi" }] });
      expect(front.stats).toEqual({ requests: 1, marksRemoved: 1 });
    } finally { front.stop(); behind.close(); behind.closeAllConnections(); }
  });

  it("is refused with the direct path, and its runs are kept apart in the report", async () => {
    const { claude } = stub({ replies: [{ match: "capital city of Australia", reply: "Canberra" }] });
    const cleanup = new Cleanup();
    try {
      await expect(runSandbox(options(claude, { tasks: ["lean-control"], paths: ["direct", "mesh"], naiveAgent: true }), cleanup, fakeDeps())).rejects.toThrow(/cannot be used with the direct path/);
    } finally { cleanup.run(); }
    expect(parseRunnerArgs(["--naive-agent"]).naiveAgent).toBe(true);
    const plain = row({ path: "mesh", round: "r1", costUsd: 0.01 });
    const naive = row({ path: "mesh", round: "r2", costUsd: 0.01, conditions: { ...plain.conditions, naive: true } });
    const reports = buildReports([plain, naive]);
    expect(reports).toHaveLength(2);
    expect(reports.map((report) => renderReport(report)).filter((text) => text.includes("naive agent"))).toHaveLength(1);
  }, 60_000);
});

describe("the command line", () => {
  const run = (script: string, args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const result = spawnSync(process.execPath, ["--import", "tsx", join(HERE, script), ...args], { cwd: REPO, encoding: "utf8", timeout: 100_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  it("runs a round, prints the report, and prints it again from sandbox:report", () => {
    const { claude } = stub(goodPlan());
    const out = join(scratch, "cli-out");
    const first = run("run.ts", ["--claude", claude, "--tasks", "lean-control", "--paths", "direct", "--out", out]);
    expect(first.stderr).toContain("lean-control");
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("MESH sandbox report");
    expect(first.stdout).toContain("API-rate equivalents");
    expect(first.stdout).toContain("already lean");
    expect(first.stderr).toContain("settings.json untouched");

    const again = run("report-cli.ts", ["--out", out]);
    expect(again.status).toBe(0);
    expect(again.stdout).toBe(first.stdout);
    const data = JSON.parse(run("report-cli.ts", ["--out", out, "--json"]).stdout) as { reports: Array<{ runs: number; repeat: { workloads: Array<{ workload: string }> } }> };
    expect(data.reports[0]!.runs).toBe(2);
    expect(first.stdout).toContain("token reminder left as each path has it");
    expect(data.reports[0]!.repeat.workloads[0]!.workload).toBe("already lean");
    expect(run("report-cli.ts", ["--out", out, "--since", "2999-01-01"]).stdout).toContain("No runs recorded");
  }, 120_000);

  it("exits 2 with a clear message at the usage limit, and --dry-run calls nothing", () => {
    const limited = stub({ ...goodPlan(), limitOnCalls: [1] });
    const out = join(scratch, "cli-limit");
    const stopped = run("run.ts", ["--claude", limited.claude, "--tasks", "lean-control", "--paths", "direct", "--no-token-reminder", "--out", out, "--json"]);
    expect(stopped.status).toBe(2);
    expect(stopped.stderr).toContain("the Claude login is at its usage limit");
    expect(JSON.parse(stopped.stdout).reports[0]).toMatchObject({ runs: 0, limitStops: 1 });

    const dry = run("run.ts", ["--claude", limited.claude, "--dry-run", "--all", "--out", join(scratch, "dry")]);
    expect(dry.status).toBe(0);
    expect(dry.stderr).toContain("36 runs, 126 claude calls");
    const weighted = run("run.ts", ["--dry-run", "--per-round", "4", "--seed", "7", "--out", join(scratch, "dry")]);
    expect(weighted.stderr).toContain("4 a round, drawn by weight: coding-fix 25, doc-qa 12, support-chat 10, tool-heavy 12, batch-classify 6, lean-control 6 (of 71), seed 7");
    expect(weighted.stderr).toContain("24 runs");
    expect(limited.calls()).toHaveLength(1);
    expect(existsSync(join(scratch, "dry"))).toBe(false);
  }, 120_000);
});
