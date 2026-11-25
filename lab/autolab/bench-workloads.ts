/**
 * The lab's fixed benchmark workloads.
 *
 * Ten shapes of AI workload, each a set of sessions, each session an ordered
 * list of requests with the second it is sent. They are deterministic and
 * versioned: the same version always produces the same bytes, so a baseline
 * and an experiment are compared on identical traffic. The agent sessions use
 * real tool outputs recorded from this repository (lab/agent-tasks/corpus);
 * the rest are synthetic.
 *
 * An experiment may not edit this file (it is a protected path): the benchmark
 * a change is judged by is never the change's own.
 */

import { agentSessions, corpusAvailable } from "../agent-tasks.js";
import { browsingSession } from "../browsing-shape.js";
import type { AnyObject, TimedRequest } from "../cache-stream.js";

/** Bump when any workload's bytes change. Results from different versions are never compared. */
export const BENCH_VERSION = "2026-11-25.1";

export type BenchSession = TimedRequest[];
export type BenchWorkload = {
  id: string;
  label: string;
  /** Which of the directive's workload kinds this stands for. */
  kind: string;
  /** How many tasks the workload completes; the divisor for per-task figures. */
  tasks: number;
  /** Share of requests that are retries of an earlier request, by construction. */
  retryRate: number;
  sessions: BenchSession[];
};

const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const MARK = { cache_control: { type: "ephemeral" } };

const RULES = Array.from({ length: 90 }, (_, index) =>
  `Rule ${index + 1}: when a customer on plan tier ${(index % 5) + 1} asks about ${["refunds", "invoices", "seat changes", "data export", "single sign-on", "rate limits"][index % 6]}, ` +
  `answer from the policy text only, cite section ${10 + index}.${index % 7}, and escalate if the amount exceeds ${(index + 2) * 25} units.`,
).join("\n");
const BIG_SYSTEM = `You are the support assistant for an invoicing product. Follow every rule below exactly.\n${RULES}`;
const SMALL_SYSTEM = "You classify a support message as billing, technical or other. Answer with one word.";
const TOOLS = Array.from({ length: 6 }, (_, index) => ({
  name: `lookup_${["account", "invoice", "refund", "seat", "export", "limit"][index]}`,
  description: "Look up a record for the current customer. Returns a JSON object.",
  input_schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema", title: `Lookup${index}`, type: "object",
    properties: { id: { type: "string", title: "id", description: "Record id." } }, required: ["id"],
  },
}));
const QUESTIONS = [
  "How do I get a refund for last month?", "Why was my invoice higher this cycle?", "Can I remove two seats mid-term?",
  "Where is my data export?", "Is single sign-on on my plan?", "What is my API rate limit?", "My card was charged twice.",
  "Can I switch to annual billing?", "How do I add a billing contact?", "The export link expired.",
];

function oneShot(model: string, system: string, index: number, tools: boolean): AnyObject {
  return { model, max_tokens: 400, system, ...(tools ? { tools: TOOLS } : {}), messages: [{ role: "user", content: `Customer ${index}: ${QUESTIONS[index % QUESTIONS.length]}` }] };
}

/** Independent one-shot calls: each is its own one-request session. */
function oneShots(count: number, spacingSeconds: number, build: (index: number) => AnyObject, outputTokens: number): BenchSession[] {
  return Array.from({ length: count }, (_, index) => [{ atSeconds: index * spacingSeconds, request: build(index), outputTokens }]);
}

function chat(model: string, session: number, turns: number, startSeconds: number, gapSeconds: number): BenchSession {
  const messages: AnyObject[] = [];
  const out: BenchSession = [];
  for (let turn = 0; turn < turns; turn += 1) {
    messages.push({ role: "user", content: `Session ${session}, question ${turn + 1}: ${QUESTIONS[(session + turn) % QUESTIONS.length]} Be specific about plan tier ${turn % 5 + 1}.` });
    out.push({ atSeconds: startSeconds + turn * gapSeconds, request: { model, max_tokens: 600, system: BIG_SYSTEM, tools: TOOLS, messages: [...messages] }, outputTokens: 180 });
    messages.push({ role: "assistant", content: `Answer ${turn + 1} for session ${session}: under section ${10 + turn}.${turn % 7} the policy allows this within the billing period; the next step is to open the billing page and confirm the change. `.repeat(3) });
  }
  return out;
}

function ragSessions(count: number): BenchSession[] {
  const chunks = Array.from({ length: 8 }, (_, index) =>
    `Document ${index + 1}. ${`Section ${index + 1} of the handbook explains the handling of case type ${index + 1}, its deadlines, the evidence required and the escalation path. `.repeat(14)}`);
  return oneShots(count, 40, (index) => ({
    model: SONNET, max_tokens: 500, system: BIG_SYSTEM,
    messages: [{ role: "user", content: `Context:\n${[chunks[index % 8], chunks[(index * 3 + 1) % 8], chunks[(index * 5 + 2) % 8]].join("\n\n")}\n\nQuestion ${index}: ${QUESTIONS[index % QUESTIONS.length]}` }],
  }), 200);
}

/** What a caching client sends: a breakpoint after the system prompt and one on the newest block. */
function withCallerBreakpoints(request: AnyObject): AnyObject {
  const system = typeof request.system === "string"
    ? [{ type: "text", text: request.system, ...MARK }]
    : (request.system as AnyObject[]).map((block, index, all) => (index === all.length - 1 ? { ...block, ...MARK } : block));
  const messages = (request.messages as AnyObject[]).map((message, index, all) => {
    if (index !== all.length - 1) return message;
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content as AnyObject[]);
    return { ...message, content: blocks.map((block, at, list) => (at === list.length - 1 ? { ...block, ...MARK } : block)) };
  });
  return { ...request, system, messages };
}

function agentLoops(options: { parallel?: boolean; callerCached?: boolean; only?: string } = {}): BenchSession[] {
  let clock = 0;
  return agentSessions().filter(({ id }) => options.only === undefined || id === options.only).map(({ session }) => {
    const start = options.parallel ? 0 : clock;
    const turns = session.requests.map((request, turn) => ({
      atSeconds: start + turn * 20,
      request: options.callerCached ? withCallerBreakpoints(request) : request,
      outputTokens: session.outputTokens[turn] ?? 0,
    }));
    clock += session.requests.length * 20 + 60;
    return turns;
  });
}

/** An agent loop in which every third call is sent twice (a client retry after a timeout). */
function retryingLoops(): { sessions: BenchSession[]; retryRate: number } {
  let retries = 0;
  let total = 0;
  const sessions = agentLoops().map((session) => {
    const out: BenchSession = [];
    session.forEach((timed, index) => {
      out.push(timed);
      total += 1;
      if (index % 3 === 2) {
        out.push({ ...timed, atSeconds: timed.atSeconds + 8 });
        retries += 1;
        total += 1;
      }
    });
    return out;
  });
  return { sessions, retryRate: total === 0 ? 0 : retries / total };
}

/** The benchmark suite. Needs the recorded tool outputs (lab/agent-tasks/corpus). */
export function benchWorkloads(): BenchWorkload[] {
  if (!corpusAvailable()) throw new Error("The recorded tool outputs are missing. Record them with: bash lab/agent-tasks/capture.sh");
  const browsing = browsingSession(20);
  const retrying = retryingLoops();
  return [
    { id: "simple", label: "Simple LLM requests", kind: "simple LLM requests", tasks: 40, retryRate: 0,
      sessions: oneShots(40, 20, (index) => oneShot(SONNET, SMALL_SYSTEM, index, false), 4) },
    { id: "agent-loop", label: "Multi-step agent loops (client does not cache)", kind: "multi-step agentic workflows", tasks: 5, retryRate: 0,
      sessions: agentLoops() },
    { id: "agent-loop-cached", label: "Multi-step agent loops (client caches, as Claude Code does)", kind: "multi-step agentic workflows", tasks: 5, retryRate: 0,
      sessions: agentLoops({ callerCached: true }) },
    { id: "repeated-tools", label: "Repeated tool calls: a browsing agent", kind: "repeated tool calls", tasks: 1, retryRate: 0,
      sessions: [browsing.requests.map((request, index) => ({ atSeconds: index * 15, request, outputTokens: browsing.outputTokens[index] ?? 0 }))] },
    { id: "long-context", label: "Long-context chats", kind: "long-context interactions", tasks: 2, retryRate: 0,
      sessions: [chat(SONNET, 0, 30, 0, 45), chat(SONNET, 1, 30, 2_000, 45)] },
    { id: "rag", label: "Retrieval-augmented one-shot questions", kind: "retrieval-augmented generation", tasks: 36, retryRate: 0,
      sessions: ragSessions(36) },
    { id: "multi-model", label: "Two models on one workload", kind: "multi-model workflows", tasks: 4, retryRate: 0,
      sessions: [chat(SONNET, 10, 8, 0, 30), chat(HAIKU, 11, 8, 10, 30), chat(SONNET, 12, 8, 600, 30), chat(HAIKU, 13, 8, 610, 30)] },
    { id: "repeated-system", label: "Repeated system instructions on one-shot calls", kind: "repeated system instructions", tasks: 40, retryRate: 0,
      sessions: oneShots(40, 20, (index) => oneShot(SONNET, BIG_SYSTEM, index, true), 120) },
    { id: "large-api-responses", label: "Large API responses in tool results", kind: "large API responses", tasks: 1, retryRate: 0,
      sessions: agentLoops({ only: "api-analysis" }) },
    { id: "high-frequency", label: "High-frequency calls: five sub-agents at once", kind: "high-frequency API calls", tasks: 5, retryRate: 0,
      sessions: agentLoops({ parallel: true }) },
    { id: "retries", label: "Agent loops with client retries", kind: "workflows with retries and failures", tasks: 5, retryRate: retrying.retryRate,
      sessions: retrying.sessions },
  ];
}

export const BENCH_WORKLOAD_IDS = [
  "simple", "agent-loop", "agent-loop-cached", "repeated-tools", "long-context", "rag", "multi-model", "repeated-system",
  "large-api-responses", "high-frequency", "retries",
] as const;
