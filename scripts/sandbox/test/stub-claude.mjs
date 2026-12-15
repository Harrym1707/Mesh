#!/usr/bin/env node
/**
 * A stand-in for the `claude` binary, for the sandbox's offline tests. It makes
 * no network call. It prints the JSON `claude -p --output-format json` prints,
 * with made-up but consistent token counts.
 *
 * A test copies this file into a folder of its own and puts a `plan.json`
 * beside it; the stub keeps its state there too:
 *
 *   plan.json     { replies: [{ match, reply, write? }], defaultReply?,
 *                   limitOnCalls?: number[], limitMessage?, secondModel? }
 *   calls.jsonl   one line per call: arguments, working folder, prompt, environment
 *   sessions.json the prompts and running token totals of every persisted session, for --resume
 *
 * Like the real CLI, a resumed call reports `modelUsage` for the whole session
 * so far (the totals are restored and added to), while the top-level `usage`
 * is this call's alone.
 *
 * In a reply, "{{history}}" becomes every prompt of the session so far, so a
 * test can tell whether steps were chained into one session. `write` is a map
 * of relative path to content, written into the working folder, standing in
 * for an agent that edits files.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  console.log("0.0.0-stub (Claude Code)");
  process.exit(0);
}

const VALUE_OPTIONS = new Set([
  "--model", "--output-format", "--setting-sources", "--max-turns", "--system-prompt", "--append-system-prompt",
  "--tools", "--permission-mode", "--mcp-config", "--resume", "--settings",
]);
const options = {};
const flags = [];
for (let index = 0; index < argv.length; index += 1) {
  const key = argv[index];
  if (VALUE_OPTIONS.has(key)) { options[key] = argv[index + 1]; index += 1; }
  else if (key === "--allowedTools") {
    const list = [];
    while (argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) { list.push(argv[index + 1]); index += 1; }
    options[key] = list;
  } else flags.push(key);
}

const readJson = (path, fallback) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback);

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  const plan = readJson(join(HERE, "plan.json"), {});
  const callsPath = join(HERE, "calls.jsonl");
  const n = (existsSync(callsPath) ? readFileSync(callsPath, "utf8").split("\n").filter((line) => line !== "").length : 0) + 1;
  appendFileSync(callsPath, `${JSON.stringify({
    n, argv, options, flags, cwd: process.cwd(), promptLength: prompt.length, prompt: prompt.slice(0, 300),
    env: {
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
      ENABLE_TOOL_SEARCH: process.env.ENABLE_TOOL_SEARCH ?? null,
      MAX_THINKING_TOKENS: process.env.MAX_THINKING_TOKENS ?? null,
      CLAUDE_CODE_TOTAL_TOKENS_REMINDER: process.env.CLAUDE_CODE_TOTAL_TOKENS_REMINDER ?? null,
      PATH: process.env.PATH ?? null,
    },
    envKeys: Object.keys(process.env).sort(),
  })}\n`);

  const base = { type: "result", duration_ms: 12, duration_api_ms: 10, permission_denials: [] };
  const model = options["--model"] ?? "claude-haiku-4-5";

  if ((plan.limitOnCalls ?? []).includes(n)) {
    console.log(JSON.stringify({
      ...base, subtype: "success", is_error: true, api_error_status: 429, num_turns: 1,
      result: plan.limitMessage ?? "You've hit your session limit · resets 1am (Europe/London)",
      session_id: `stub-limit-${n}`, total_cost_usd: 0, usage: {}, modelUsage: {},
    }));
    process.exit(1);
  }

  const sessionsPath = join(HERE, "sessions.json");
  const sessions = readJson(sessionsPath, {});
  const resumed = options["--resume"];
  if (resumed !== undefined && sessions[resumed] === undefined) {
    console.log(JSON.stringify({
      ...base, subtype: "error_during_execution", is_error: true, api_error_status: null, num_turns: 0,
      result: `No conversation found with session ID: ${resumed}`, session_id: resumed, usage: {}, modelUsage: {},
    }));
    process.exit(1);
  }
  const sessionId = resumed ?? `stub-session-${n}`;
  const earlier = sessions[sessionId]?.prompts ?? [];
  const before = sessions[sessionId]?.totals ?? {};
  const history = [...earlier, prompt];

  const chosen = (plan.replies ?? []).find((entry) => prompt.includes(entry.match));
  for (const [path, content] of Object.entries(chosen?.write ?? {})) {
    mkdirSync(dirname(join(process.cwd(), path)), { recursive: true });
    writeFileSync(join(process.cwd(), path), content);
  }
  const reply = (chosen?.reply ?? plan.defaultReply ?? "OK").replace("{{history}}", history.join("\n"));

  // Made-up counts with the right structure: the history is read from cache,
  // the new prompt is written to it (60% at 1h), the system prompt is fresh input.
  const tokens = (text) => Math.ceil((text ?? "").length / 4);
  const fresh = tokens(options["--system-prompt"]) + 3;
  const cacheRead = tokens(earlier.join(""));
  const cacheWrite = tokens(prompt);
  const write1h = Math.floor(cacheWrite * 0.6);
  const thisCall = {
    [model]: {
      inputTokens: fresh, outputTokens: 5, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: cacheWrite,
      cacheCreationEphemeral5mInputTokens: cacheWrite - write1h, cacheCreationEphemeral1hInputTokens: write1h,
    },
  };
  if (plan.secondModel !== undefined) {
    thisCall[plan.secondModel] = {
      inputTokens: 7, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      cacheCreationEphemeral5mInputTokens: 0, cacheCreationEphemeral1hInputTokens: 0,
    };
  }
  // The session's running totals: what the real CLI prints as modelUsage.
  const modelUsage = {};
  for (const id of new Set([...Object.keys(before), ...Object.keys(thisCall)])) {
    modelUsage[id] = { webSearchRequests: 0, costUSD: 0, contextWindow: 200000 };
    for (const key of Object.keys(thisCall[model])) modelUsage[id][key] = (before[id]?.[key] ?? 0) + (thisCall[id]?.[key] ?? 0);
  }
  if (!flags.includes("--no-session-persistence")) {
    sessions[sessionId] = { prompts: history, totals: modelUsage };
    writeFileSync(sessionsPath, JSON.stringify(sessions));
  }
  console.log(JSON.stringify({
    ...base, subtype: "success", is_error: false, api_error_status: null, num_turns: 1, result: reply, session_id: sessionId,
    total_cost_usd: 0,
    usage: {
      input_tokens: fresh, output_tokens: 5, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
      cache_creation: { ephemeral_5m_input_tokens: cacheWrite - write1h, ephemeral_1h_input_tokens: write1h },
    },
    modelUsage,
  }));
});
