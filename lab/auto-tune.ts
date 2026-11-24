/**
 * Auto-tuning benchmark: what a fresh install saves, what it saves once Mesh
 * has switched on the levers it can judge by itself, and what a hand-tuned
 * configuration saves - side by side, per agent workload.
 *
 * SIMULATOR. Every figure here is priced from request text under the
 * provider's published cache rules with Mesh's approximate token counter. No
 * model is run and no provider is called, so quality is not measured. The
 * figures are whole-bill (input + output) against the same traffic with no
 * Mesh in front of it.
 *
 * It also answers the question a default-on cache stamp has to answer first:
 * WHEN DOES THE STAMP RAISE THE BILL? Each workload is priced with the stamp
 * forced on, and next to that is what Theo predicts from the content-blind
 * features alone, and whether he would switch it on. The property that
 * matters is in the last column: he must never say "switch on" where the
 * stamp loses money.
 */

import { approximateTokenCount } from "../packages/core/src/token-reduction.js";
import { extractBlindFeatures } from "../packages/sdk-js/src/blind-features.js";
import { CachePrefixVolatilityGuard } from "../packages/sdk-js/src/cache-volatility-guard.js";
import { reduceRequest, type MeshTokenReductionConfig } from "../packages/sdk-js/src/reduce-request.js";
import {
  assessCacheStamp,
  assessJsonToolResults,
  simulateStamp,
  type RateLeverAssessment,
  type TimedFeatures,
} from "../packages/sdk-js/src/theo-rate-levers.js";
import { agentSessions, corpus, corpusAvailable } from "./agent-tasks.js";
import { browsingSession } from "./browsing-shape.js";
import { liveCodingAgentRequests } from "./live-shapes.js";

type AnyObject = Record<string, unknown>;

export type TimedRequest = { atSeconds: number; request: AnyObject; outputTokens: number };

export type AutoTuneWorkload = {
  id: string;
  label: string;
  /** What makes this shape interesting for a rate lever. */
  note: string;
  requests: TimedRequest[];
};

const MODEL = "claude-sonnet-5-5";
/** Output is billed at five times input on the model these sessions name. */
const OUTPUT_MULTIPLIER = 5;
const WRITE_MULTIPLIER = 1.25;
const READ_MULTIPLIER = 0.1;
const TTL_SECONDS = 300;
/** A written entry is readable only once its writer has started to answer. */
const READABLE_AFTER_SECONDS = 3;
const MINIMUM_CACHEABLE_TOKENS = 1_024;
const START = Date.parse("2026-11-23T09:00:00.000Z");
const HMAC_KEY = "lab-auto-tune-not-a-secret";

// ---------------------------------------------------------------------------
// Text-level pricing of a timed request stream with explicit breakpoints
// ---------------------------------------------------------------------------

/** The prompt as the provider reads it, with the offset of every block-level breakpoint. */
function layout(request: AnyObject): { content: string; breakpoints: { offset: number; hour: boolean }[] } {
  let content = JSON.stringify(request.tools ?? []);
  const breakpoints: { offset: number; hour: boolean }[] = [];
  const add = (text: string, block: unknown): void => {
    content += `\n${text}`;
    if (typeof block === "object" && block !== null && "cache_control" in block) {
      const marker = (block as AnyObject).cache_control as AnyObject | undefined;
      breakpoints.push({ offset: content.length, hour: marker?.ttl === "1h" });
    }
  };
  const blockText = (role: string, block: AnyObject): string => {
    if (block.type === "tool_result") {
      return `result:${typeof block.content === "string" ? block.content : JSON.stringify(block.content)}`;
    }
    if (block.type === "tool_use") return `call:${JSON.stringify({ name: block.name, input: block.input })}`;
    return `${role}:${typeof block.text === "string" ? block.text : JSON.stringify(block)}`;
  };
  if (typeof request.system === "string") add(`system:${request.system}`, undefined);
  else for (const block of (request.system as AnyObject[] | undefined) ?? []) add(`system:${String(block.text)}`, block);
  for (const message of (request.messages as AnyObject[] | undefined) ?? []) {
    const role = String(message.role);
    if (typeof message.content === "string") add(`${role}:${message.content}`, undefined);
    else for (const block of (message.content as AnyObject[] | undefined) ?? []) add(blockText(role, block), block);
  }
  return { content, breakpoints };
}

export type PricedStream = {
  /** Token-equivalents at the base input rate. */
  inputUnits: number;
  outputUnits: number;
  units: number;
  inputTokens: number;
  readTokens: number;
  writeTokens: number;
};

/**
 * Price a stream under the documented rules: a request reads the longest live
 * earlier entry its prompt starts with, writes from there to its last
 * breakpoint at the write rate, and pays the rest at the plain rate. An entry
 * expires 5 minutes after its last use and cannot be read until 3 seconds
 * after it was written, so requests sent together each pay their own write.
 */
export function priceStream(requests: readonly TimedRequest[]): PricedStream {
  const entries: { prefix: string; lastUsed: number; readableAt: number; ttl: number }[] = [];
  const priced: PricedStream = { inputUnits: 0, outputUnits: 0, units: 0, inputTokens: 0, readTokens: 0, writeTokens: 0 };
  for (const { atSeconds, request, outputTokens } of [...requests].sort((a, b) => a.atSeconds - b.atSeconds)) {
    const { content, breakpoints } = layout(request);
    const total = approximateTokenCount(content);
    const live = breakpoints.filter(({ offset }) => approximateTokenCount(content.slice(0, offset)) >= MINIMUM_CACHEABLE_TOKENS);
    const lastBreakpoint = live.length > 0 ? Math.max(...live.map(({ offset }) => offset)) : 0;
    // The hour-long lifetime doubles the write charge.
    const writeMultiplier = live.some(({ hour }) => hour) ? 2 : WRITE_MULTIPLIER;
    let hit: (typeof entries)[number] | undefined;
    for (const entry of entries) {
      if (atSeconds - entry.lastUsed > entry.ttl || atSeconds < entry.readableAt) continue;
      if (entry.prefix.length > lastBreakpoint) continue;
      if (hit !== undefined && entry.prefix.length <= hit.prefix.length) continue;
      if (content.startsWith(entry.prefix)) hit = entry;
    }
    const readChars = hit?.prefix.length ?? 0;
    if (hit !== undefined) hit.lastUsed = atSeconds;
    const read = approximateTokenCount(content.slice(0, readChars));
    const write = lastBreakpoint > readChars ? approximateTokenCount(content.slice(readChars, lastBreakpoint)) : 0;
    const fresh = Math.max(0, total - read - write);
    priced.inputTokens += total;
    priced.readTokens += read;
    priced.writeTokens += write;
    priced.inputUnits += read * READ_MULTIPLIER + write * writeMultiplier + fresh;
    priced.outputUnits += outputTokens * OUTPUT_MULTIPLIER;
    for (const { offset, hour } of live) {
      const prefix = content.slice(0, offset);
      const ttl = hour ? 3_600 : TTL_SECONDS;
      const existing = entries.find((entry) => entry.prefix === prefix);
      if (existing !== undefined && atSeconds - existing.lastUsed <= existing.ttl) existing.lastUsed = atSeconds;
      else {
        if (existing !== undefined) entries.splice(entries.indexOf(existing), 1);
        entries.push({ prefix, lastUsed: atSeconds, readableAt: atSeconds + READABLE_AFTER_SECONDS, ttl });
      }
    }
  }
  priced.units = priced.inputUnits + priced.outputUnits;
  return priced;
}

// ---------------------------------------------------------------------------
// Configurations
// ---------------------------------------------------------------------------

/** What `mesh start` applies with nothing configured: the three lossless levers. */
export const FRESH_INSTALL: MeshTokenReductionConfig = { toolSchemas: true, duplicateContext: true, repairCachePrefix: true };

/**
 * The hand-tuned configuration: the cache stamp, JSON tool-result compaction
 * and the two lossy levers the live coding agent ran with. The lossy pair
 * (history compaction, fresh tool-result cap) may only be enforced with a
 * replay proof on the customer's own traffic.
 */
export const HAND_TUNED: MeshTokenReductionConfig = {
  ...FRESH_INSTALL,
  cacheTtl: "5m",
  toolResultJson: true,
  historyCompaction: true,
  freshToolResultCap: { maximumTokens: 600 },
};

/** Run a stream through the real reducer under one configuration (one guard per stream, as the proxy keeps). */
function reduceStream(requests: readonly TimedRequest[], config: MeshTokenReductionConfig | undefined): TimedRequest[] {
  if (config === undefined) return [...requests];
  const guarded: MeshTokenReductionConfig = config.cacheTtl === undefined
    ? config
    : { ...config, cacheVolatilityGuard: new CachePrefixVolatilityGuard() };
  return [...requests]
    .sort((a, b) => a.atSeconds - b.atSeconds)
    .map((timed) => ({ ...timed, request: reduceRequest(timed.request, guarded).request as AnyObject }));
}

/** The content-blind record the proxy would have written for each request. */
export function blindRecords(requests: readonly TimedRequest[]): TimedFeatures[] {
  return requests.map(({ atSeconds, request }) => ({
    timestamp: new Date(START + atSeconds * 1000).toISOString(),
    features: extractBlindFeatures(request, { hmacKey: HMAC_KEY }),
  }));
}

// ---------------------------------------------------------------------------
// Workloads
// ---------------------------------------------------------------------------

const RULES = Array.from({ length: 90 }, (_, index) =>
  `Rule ${index + 1}: when a customer on plan tier ${(index % 5) + 1} asks about ${["refunds", "invoices", "seat changes", "data export", "single sign-on", "rate limits"][index % 6]}, ` +
  `answer from the policy text only, cite section ${10 + index}.${index % 7}, and escalate if the amount exceeds ${(index + 2) * 25} units.`,
).join("\n");
const BIG_SYSTEM = `You are the support assistant for an invoicing product. Follow every rule below exactly.\n${RULES}`;
const SMALL_SYSTEM = "You classify a support message as billing, technical or other. Answer with one word.";
const SUPPORT_TOOLS = Array.from({ length: 6 }, (_, index) => ({
  name: `lookup_${["account", "invoice", "refund", "seat", "export", "limit"][index]}`,
  description: "Look up a record for the current customer. Returns a JSON object.",
  input_schema: { type: "object", properties: { id: { type: "string", description: "Record id." } }, required: ["id"] },
}));
const QUESTIONS = [
  "How do I get a refund for last month?", "Why was my invoice higher this cycle?", "Can I remove two seats mid-term?",
  "Where is my data export?", "Is single sign-on on my plan?", "What is my API rate limit?", "My card was charged twice.",
  "Can I switch to annual billing?", "How do I add a billing contact?", "The export link expired.",
];

function oneShot(system: string, index: number, withTools: boolean): AnyObject {
  return {
    model: MODEL,
    max_tokens: 400,
    system,
    ...(withTools ? { tools: SUPPORT_TOOLS } : {}),
    messages: [{ role: "user", content: `Customer ${index}: ${QUESTIONS[index % QUESTIONS.length]}` }],
  };
}

function oneShotStream(spacingSeconds: number, count = 40): TimedRequest[] {
  return Array.from({ length: count }, (_, index) => ({
    atSeconds: index * spacingSeconds, request: oneShot(BIG_SYSTEM, index, true), outputTokens: 120,
  }));
}

/** A multi-turn chat: each turn re-sends the history. */
function chatSession(session: number, turns: number, startSeconds: number, gapSeconds: number): TimedRequest[] {
  const messages: AnyObject[] = [];
  const out: TimedRequest[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    messages.push({ role: "user", content: `Session ${session}, question ${turn + 1}: ${QUESTIONS[(session + turn) % QUESTIONS.length]} Please be specific about plan tier ${turn % 5 + 1}.` });
    out.push({
      atSeconds: startSeconds + turn * gapSeconds,
      request: { model: MODEL, max_tokens: 600, system: BIG_SYSTEM, tools: SUPPORT_TOOLS, messages: [...messages] },
      outputTokens: 180,
    });
    messages.push({ role: "assistant", content: `Answer ${turn + 1} for session ${session}: under section ${10 + turn}.${turn % 7} the policy allows this within the billing period; the next step is to open the billing page and confirm the change. `.repeat(3) });
  }
  return out;
}

function ragStream(count = 36): TimedRequest[] {
  const chunks = Array.from({ length: 8 }, (_, index) =>
    `Document ${index + 1}. ${`Section ${index + 1} of the handbook explains the handling of case type ${index + 1}, its deadlines, the evidence required and the escalation path. `.repeat(14)}`);
  return Array.from({ length: count }, (_, index) => {
    const picked = [chunks[index % 8]!, chunks[(index * 3 + 1) % 8]!, chunks[(index * 5 + 2) % 8]!];
    return {
      atSeconds: index * 40,
      request: {
        model: MODEL,
        max_tokens: 500,
        system: BIG_SYSTEM,
        messages: [{ role: "user", content: `Context:\n${picked.join("\n\n")}\n\nQuestion ${index}: ${QUESTIONS[index % QUESTIONS.length]}` }],
      },
      outputTokens: 200,
    };
  });
}

/** Sessions of an agent loop one after another: turns `turnGap` apart, sessions `sessionGap` apart. */
function agentLoops(options: { overhead?: "small" | "large"; turnGap?: number; sessionGap?: number; parallel?: boolean; callerCached?: boolean } = {}): TimedRequest[] {
  const out: TimedRequest[] = [];
  let clock = 0;
  for (const { session, cachedSession } of agentSessions({ overhead: options.overhead ?? "small" })) {
    const source = options.callerCached ? cachedSession : session;
    source.requests.forEach((request, turn) => {
      out.push({
        atSeconds: (options.parallel ? 0 : clock) + turn * (options.turnGap ?? 20),
        request,
        outputTokens: source.outputTokens[turn] ?? 0,
      });
    });
    if (!options.parallel) clock += source.requests.length * (options.turnGap ?? 20) + (options.sessionGap ?? 60);
  }
  return out;
}

/** The auto-tuning workloads. Needs the recorded tool outputs (lab/agent-tasks/corpus). */
export function autoTuneWorkloads(): AutoTuneWorkload[] {
  if (!corpusAvailable()) throw new Error("The recorded tool outputs are missing. Record them with: bash lab/agent-tasks/capture.sh");
  const browsing = browsingSession(24);
  const clock = liveCodingAgentRequests();
  // A per-request id in the MIDDLE of the system prompt: prefix repair only moves opening lines, so this churns.
  const churn = chatSession(900, 8, 0, 20).map((timed, index) => ({
    ...timed,
    request: { ...timed.request, system: `${BIG_SYSTEM.slice(0, 2_000)}\nrequest ${index}-${(index * 7919) % 104729}\n${BIG_SYSTEM.slice(2_000)}` },
  }));
  return [
    { id: "agent-loop", label: "Tool-using agent loops", note: "five sessions, turns 20 s apart", requests: agentLoops() },
    { id: "mcp-heavy", label: "Agent loops with a large MCP tool catalogue", note: "about 9,000 tokens of tool definitions on every request", requests: agentLoops({ overhead: "large" }) },
    { id: "fan-out", label: "Multi-agent fan-out", note: "five sub-agents started at the same moment on one shared prefix", requests: agentLoops({ parallel: true }) },
    { id: "browsing", label: "Browsing agent", note: "24 page snapshots, turns 15 s apart", requests: browsing.requests.map((request, index) => ({ atSeconds: index * 15, request, outputTokens: browsing.outputTokens[index] ?? 0 })) },
    { id: "long-chat", label: "Long chat histories", note: "three 30-turn chats, turns 45 s apart", requests: [0, 1, 2].flatMap((session) => chatSession(session, 30, session * 1_500, 45)) },
    { id: "rag", label: "RAG with repeated context", note: "one-shot questions 40 s apart, shared instructions, retrieved chunks in changing order", requests: ragStream() },
    { id: "api-busy", label: "One-shot API calls, busy", note: "shared instructions, a call every 20 s", requests: oneShotStream(20) },
    { id: "api-4min", label: "One-shot API calls, every 4 minutes", note: "inside the 5-minute cache lifetime", requests: oneShotStream(240) },
    { id: "api-6min", label: "One-shot API calls, every 6 minutes", note: "just outside the 5-minute cache lifetime", requests: oneShotStream(360) },
    { id: "api-2h", label: "One-shot API calls, every 2 hours", note: "outside both cache lifetimes", requests: oneShotStream(7_200) },
    { id: "short-chats", label: "Short chats far apart", note: "3-turn chats, turns 30 s apart, a new chat every 30 minutes", requests: Array.from({ length: 12 }, (_, session) => chatSession(100 + session, 3, session * 1_800, 30)).flat() },
    { id: "small-prompt", label: "One-shot calls with a small prompt", note: "nothing large enough to cache", requests: Array.from({ length: 40 }, (_, index) => ({ atSeconds: index * 20, request: oneShot(SMALL_SYSTEM, index, false), outputTokens: 4 })) },
    { id: "clock-prefix", label: "Agent with a clock at the top of its instructions", note: "the live coding agent's shape; prefix repair moves the clock", requests: [0, 1, 2, 3, 4, 5].flatMap((session) => clock.map((request, turn) => ({ atSeconds: session * 200 + turn * 20, request: { ...request, messages: [{ role: "user", content: `Run ${session}.` }, { role: "assistant", content: "Understood." }, ...(request.messages as AnyObject[])] }, outputTokens: 250 }))) },
    { id: "churning-prefix", label: "Instructions that change every request", note: "a per-request id in the middle of the instructions", requests: churn },
    { id: "caller-caches", label: "Client that already caches (Claude Code's shape)", note: "the caller places its own cache breakpoints", requests: agentLoops({ callerCached: true }) },
  ];
}

// ---------------------------------------------------------------------------
// The benchmark
// ---------------------------------------------------------------------------

export type AutoTuneRow = {
  id: string;
  label: string;
  note: string;
  requests: number;
  /** Effect of forcing the stamp on, on the INPUT bill of the fresh-install traffic. Negative = the stamp costs money. */
  stampInputEffectPercent: number;
  /** The same effect as Theo predicts it from content-blind features. */
  predictedInputEffectPercent: number;
  cacheAssessment: RateLeverAssessment;
  jsonAssessment: RateLeverAssessment;
  /** Whole-bill saving against no Mesh, in percent. */
  freshPercent: number;
  /** Fresh install + the cache stamp where Theo would switch it on. */
  autoPercent: number;
  /** As `autoPercent`, plus JSON tool-result compaction where Theo's count says it matters. */
  autoWithJsonPercent: number;
  /** Fresh install with the stamp forced on regardless of Theo. */
  stampAlwaysPercent: number;
  /** The hand-tuned configuration, lossy levers included. */
  tunedPercent: number;
};

const saving = (baseline: number, units: number): number => (baseline === 0 ? 0 : ((baseline - units) / baseline) * 100);

export function qualifyAutoTune(): AutoTuneRow[] {
  return autoTuneWorkloads().map((workload) => {
    const none = priceStream(workload.requests);
    const fresh = priceStream(reduceStream(workload.requests, FRESH_INSTALL));
    const stamped = priceStream(reduceStream(workload.requests, { ...FRESH_INSTALL, cacheTtl: "5m" }));
    const tuned = priceStream(reduceStream(workload.requests, HAND_TUNED));

    const records = blindRecords(workload.requests);
    // The provider reports cache traffic on unstamped requests only when the caller caches for itself.
    const providerCacheAlreadySeen = none.readTokens + none.writeTokens > 0;
    const cacheAssessment = assessCacheStamp(records, { providerCacheAlreadySeen });
    const jsonAssessment = assessJsonToolResults(records);
    const predicted = simulateStamp(records);

    const autoConfig: MeshTokenReductionConfig = {
      ...FRESH_INSTALL,
      ...(cacheAssessment.verdict === "switch-on" ? { cacheTtl: cacheAssessment.lever === "cache-ttl-1h" ? "1h" as const : "5m" as const } : {}),
    };
    const auto = priceStream(reduceStream(workload.requests, autoConfig));
    const autoJson = priceStream(reduceStream(workload.requests, {
      ...autoConfig,
      ...(jsonAssessment.verdict === "switch-on" ? { toolResultJson: true } : {}),
    }));

    return {
      id: workload.id,
      label: workload.label,
      note: workload.note,
      requests: workload.requests.length,
      stampInputEffectPercent: saving(fresh.inputUnits, stamped.inputUnits),
      predictedInputEffectPercent: predicted.inputSavingPercent,
      cacheAssessment,
      jsonAssessment,
      freshPercent: saving(none.units, fresh.units),
      autoPercent: saving(none.units, auto.units),
      autoWithJsonPercent: saving(none.units, autoJson.units),
      stampAlwaysPercent: saving(none.units, stamped.units),
      tunedPercent: saving(none.units, tuned.units),
    };
  });
}

/** Used by the corpus check in tests. */
export const autoTuneCorpusProbe = (): number => corpus("gh-check-runs.json").length;
