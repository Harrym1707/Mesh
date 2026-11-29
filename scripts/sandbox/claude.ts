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
import type { ModelUsage, Step } from "./types.js";
import { detectLimit, parseClaudeOutput, stepUsage, type Pricer } from "./usage.js";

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
};

export function claudeArgs(call: StepCall): string[] {
  const { step } = call;
  const args = ["-p", "--model", call.model, "--output-format", "json", "--strict-mcp-config", "--setting-sources", "", "--max-turns", String(step.maxTurns)];
  if (step.system.mode === "replace") args.push("--system-prompt", step.system.text);
  if (step.system.mode === "append") args.push("--append-system-prompt", step.system.text);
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
export function claudeEnv(step: Step, pathEnv: Record<string, string>): Record<string, string> {
  const extra: Record<string, string> = { ...pathEnv };
  if (step.thinking === "off") extra.MAX_THINKING_TOKENS = "0";
  if (step.toolSearch === "off") extra.ENABLE_TOOL_SEARCH = "false";
  return cleanEnv(extra);
}

export type StepOutcome =
  | { kind: "ok"; reply: string; sessionId: string | null; usage: Record<string, ModelUsage>; turns: number }
  | { kind: "limit"; message: string }
  | { kind: "error"; error: string; usage: Record<string, ModelUsage>; turns: number };

/** Turn what the CLI printed into an outcome. Split out so it can be tested without a process. */
export function readOutcome(stdout: string, stderr: string, timedOut: boolean, price?: Pricer): StepOutcome {
  const parsed = parseClaudeOutput(stdout);
  const limit = detectLimit(parsed);
  if (limit !== null) return { kind: "limit", message: limit };
  if (parsed === null) {
    const said = (stderr || stdout || "no output").trim().slice(0, 300);
    return { kind: "error", error: timedOut ? `timed out: ${said}` : said, usage: {}, turns: 0 };
  }
  const usage = stepUsage(parsed, price);
  const turns = typeof parsed.num_turns === "number" ? parsed.num_turns : 0;
  if (parsed.is_error !== false) {
    const why = typeof parsed.result === "string" && parsed.result !== "" ? parsed.result : String(parsed.subtype ?? "the CLI reported an error");
    return { kind: "error", error: why.slice(0, 300), usage, turns };
  }
  return {
    kind: "ok",
    reply: typeof parsed.result === "string" ? parsed.result : "",
    sessionId: typeof parsed.session_id === "string" ? parsed.session_id : null,
    usage,
    turns,
  };
}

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
  price?: Pricer,
): Promise<StepOutcome> {
  return new Promise((done) => {
    const { command, args } = claudeCommand(claude, claudeArgs(call));
    const child = spawn(command, args, {
      cwd: call.workdir,
      env: claudeEnv(call.step, pathEnv),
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
      done(readOutcome(stdout, extraError ?? stderr, timedOut, price));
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
