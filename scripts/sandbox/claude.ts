/**
 * One headless Claude Code call, shaped by a task step.
 *
 * The owner's login is a subscription: there is no API key, so every model
 * call in the sandbox goes through the `claude` binary. Its flags are what let
 * a request look like a custom API agent instead of like Claude Code:
 *
 *   --system-prompt       replaces Claude Code's system prompt with the task's
 *   --tools ""            sends none of Claude Code's built-in tools
 *   --mcp-config          the task's own tools, with --strict-mcp-config so the
 *                         user's MCP servers are never loaded
 *   --setting-sources ""  loads no user, project or local settings: no plugins,
 *                         hooks or CLAUDE.md, so the input is the same on any
 *                         machine. (It reads no settings; it writes none either.)
 *   --resume <id>         continues the previous step's session
 *
 * The prompt goes in on stdin, so a long document is not an argument.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { cleanEnv } from "../lib/claude-harness.js";
import type { Step, TokenClasses } from "./types.js";
import { callTotal, detectLimit, parseClaudeOutput, reportedTokens } from "./usage.js";

const DEFAULT_STEP_TIMEOUT_MS = 10 * 60 * 1000;

/** A `--claude` path ending in .js/.mjs/.cjs is run with this Node (the test stub is one). */
export function claudeCommand(claude: string, args: string[]): { command: string; args: string[] } {
  return /\.[cm]?js$/.test(claude) ? { command: process.execPath, args: [claude, ...args] } : { command: claude, args };
}

export type StepCall = {
  model: string;
  workdir: string;
  step: Step;
  /** The session to continue, for a `resume` step. */
  resume: string | null;
  /** False when no later step resumes this session, so it need not be written to disk. */
  persistSession: boolean;
  /**
   * A line that goes at the head of the task's own content, different for each
   * path and round and the same for a path's first and repeat run. It keeps
   * the provider's prompt cache from being shared between paths: each path
   * writes its own entries on its first run and reads only those on its repeat.
   */
  tag?: string;
  /** What a rival path adds to the call: text for the system prompt, or a settings file carrying its hook. */
  rival?: { prompt?: string; settingsFile?: string };
};

/** The line a tag becomes. A fixed number of common words, so it is the same size on every path. */
export const tagLine = (tag: string): string => `Session tag: ${tag}.`;

export function claudeArgs(call: StepCall): string[] {
  const { step } = call;
  const args = ["-p", "--model", call.model, "--output-format", "json", "--strict-mcp-config", "--setting-sources", "", "--max-turns", String(step.maxTurns)];
  const tag = call.tag === undefined ? null : tagLine(call.tag);
  // The tag leads the task's own system prompt. Claude Code's own prompt cannot
  // be led by anything, so there the tag is appended to it: the prompt's cache
  // entry is still the path's own, though the tools ahead of it stay shared.
  // A prompt rival's text goes last, after the task's own prompt, as a skill or
  // a user's standing instruction would sit.
  const parts = (own: string | null): string => [tag, own, call.rival?.prompt ?? null].filter((part): part is string => part !== null).join("\n\n");
  if (step.system.mode === "replace") args.push("--system-prompt", parts(step.system.text));
  if (step.system.mode === "append") args.push("--append-system-prompt", parts(step.system.text));
  if (step.system.mode === "default" && parts(null) !== "") args.push("--append-system-prompt", parts(null));
  // A hook rival's hook reaches Claude Code this way: a settings file of ours
  // named on the command line. The user's settings are neither read nor written.
  if (call.rival?.settingsFile !== undefined) args.push("--settings", call.rival.settingsFile);
  if (step.tools === "none") args.push("--tools", "");
  else if (step.tools !== "default") args.push("--tools", step.tools.join(","));
  if (step.permissionMode !== undefined) args.push("--permission-mode", step.permissionMode);
  if (step.mcpConfig !== undefined) args.push("--mcp-config", join(call.workdir, step.mcpConfig));
  if (call.resume !== null) args.push("--resume", call.resume);
  if (!call.persistSession) args.push("--no-session-persistence");
  // Last: the option takes a list, and nothing may follow that it could swallow.
  if (step.allowedTools !== undefined && step.allowedTools.length > 0) args.push("--allowedTools", ...step.allowedTools);
  return args;
}

/**
 * The child's environment. `pathEnv` is what the path adds (the proxy address
 * and real-bill's tool-search setting); a step's own choices then apply to
 * every path alike, so they never differ between the paths being compared.
 */
export function claudeEnv(step: Step, pathEnv: Record<string, string>, pinReminderOff = false, workdir?: string): Record<string, string> {
  const own = Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) => [key, workdir === undefined ? value : value.replaceAll("{workdir}", workdir)]));
  const extra: Record<string, string> = { ...own, ...pathEnv };
  // Claude Code 2.1.330 puts a "<total_tokens>N tokens left</total_tokens>"
  // reminder near the top of the first message when talking to Anthropic
  // directly and leaves it out behind a proxy. Which of the two a session does
  // is decided by state the PREVIOUS session left on disk, so the first session
  // after a change of path sends the other path's bytes. The reminder sits
  // ahead of the task's content, so that one session can neither read nor seed
  // the cache its path's other sessions use. By default the runner deals with
  // this by settling each path before measuring on it (see SETTLE_STEP). This
  // is the other way: the documented override, which removes the reminder on
  // every path, including the direct one where real sessions carry it.
  if (pinReminderOff) extra.CLAUDE_CODE_TOTAL_TOKENS_REMINDER = "off";
  if (step.thinking === "off") extra.MAX_THINKING_TOKENS = "0";
  if (step.toolSearch === "off") extra.ENABLE_TOOL_SEARCH = "false";
  return cleanEnv(extra);
}

/**
 * `tokens` is what the CLI reported, which on a resumed session is the whole
 * session so far; `callTokens` is what the call says it used itself. The
 * runner turns the two into this call's own usage (see `ownTokens`).
 */
export type StepOutcome =
  | { kind: "ok"; reply: string; sessionId: string | null; tokens: Record<string, TokenClasses>; callTokens: number; turns: number }
  | { kind: "limit"; message: string }
  | { kind: "error"; error: string; tokens: Record<string, TokenClasses>; callTokens: number; turns: number };

/** Turn what the CLI printed into an outcome. Split out so it can be tested without a process. */
export function readOutcome(stdout: string, stderr: string, timedOut: boolean): StepOutcome {
  const parsed = parseClaudeOutput(stdout);
  const limit = detectLimit(parsed);
  if (limit !== null) return { kind: "limit", message: limit };
  if (parsed === null) {
    const said = (stderr || stdout || "no output").trim().slice(0, 300);
    return { kind: "error", error: timedOut ? `timed out: ${said}` : said, tokens: {}, callTokens: 0, turns: 0 };
  }
  const tokens = reportedTokens(parsed);
  const callTokens = callTotal(parsed);
  const turns = typeof parsed.num_turns === "number" ? parsed.num_turns : 0;
  if (parsed.is_error !== false) {
    const why = typeof parsed.result === "string" && parsed.result !== "" ? parsed.result : String(parsed.subtype ?? "the CLI reported an error");
    return { kind: "error", error: why.slice(0, 300), tokens, callTokens, turns };
  }
  return {
    kind: "ok",
    reply: typeof parsed.result === "string" ? parsed.result : "",
    sessionId: typeof parsed.session_id === "string" ? parsed.session_id : null,
    tokens,
    callTokens,
    turns,
  };
}

/**
 * A throwaway call made when the runner changes path, before anything is
 * measured there. Claude Code decides some of what it sends (the token
 * reminder above) from state its previous session saved, so the first session
 * on a new path still behaves as on the old one. This call is that first
 * session; the task's own runs then all see the path's settled behaviour. It
 * is about 500 tokens on the default model and is not recorded as a run.
 */
export const SETTLE_STEP: Step = {
  prompt: "Reply with the single word: ready",
  system: { mode: "replace", text: "You reply with one word." },
  tools: "none",
  maxTurns: 1,
  session: "fresh",
  thinking: "off",
};

/** Kill a child started detached, and everything it started (an MCP server, say). */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
}

/**
 * Run one step. `live` holds every child this process has running, so a
 * shutdown can stop exactly those and nothing else.
 */
export function runStep(
  claude: string,
  call: StepCall,
  pathEnv: Record<string, string>,
  live: Set<ChildProcess>,
  pinReminderOff = false,
): Promise<StepOutcome> {
  return new Promise((done) => {
    const { command, args } = claudeCommand(claude, claudeArgs(call));
    const child = spawn(command, args, {
      cwd: call.workdir,
      env: claudeEnv(call.step, pathEnv, pinReminderOff, call.workdir),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true, // its own process group: killable with its children, and only them
    });
    live.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
      setTimeout(() => killGroup(child, "SIGKILL"), 5000).unref();
    }, call.step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS);
    const finish = (extraError?: string): void => {
      clearTimeout(timer);
      live.delete(child);
      done(readOutcome(stdout, extraError ?? stderr, timedOut));
    };
    child.on("error", (error) => finish(error.message));
    child.on("close", () => finish());
    child.stdin.on("error", () => { /* the child exited before reading; its output says why */ });
    child.stdin.end(call.step.prompt);
  });
}

/** "2.1.330" from `claude --version`, or "unknown". */
export function claudeVersion(claude: string): string {
  const { command, args } = claudeCommand(claude, ["--version"]);
  const run = spawnSync(command, args, { env: cleanEnv({}), encoding: "utf8", timeout: 30_000 });
  const said = `${run.stdout ?? ""}`.trim();
  return /^(\S+)/.exec(said)?.[1] ?? "unknown";
}
