/**
 * The sandbox loop's shared types: what a task is, and what one run records.
 */

/** How a request reaches the provider. */
export type PathName = "direct" | "passthrough" | "mesh";
export const ALL_PATHS: readonly PathName[] = ["direct", "passthrough", "mesh"];

/** `first` is the run on a fresh working directory; `repeat` follows it at once, so the prompt cache is warm. */
export type Phase = "first" | "repeat";
export const PHASES: readonly Phase[] = ["first", "repeat"];

/**
 * The system prompt of a step.
 *   default  Claude Code's own (the request looks like Claude Code)
 *   append   Claude Code's own plus this text (--append-system-prompt)
 *   replace  only this text (--system-prompt): the request looks like a custom API agent
 */
export type SystemPrompt =
  | { mode: "default" }
  | { mode: "append"; text: string }
  | { mode: "replace"; text: string };

/** One `claude -p` call. A task is one or more of these. */
export type Step = {
  prompt: string;
  system: SystemPrompt;
  /** Built-in tools sent with the request: Claude Code's default set, none, or a named list (--tools). */
  tools: "default" | "none" | string[];
  /** Tools that may run without a permission prompt (--allowedTools). Anything else is refused in headless mode. */
  allowedTools?: string[];
  /** --permission-mode. Only `acceptEdits` is used: file edits inside the working directory go ahead. */
  permissionMode?: "acceptEdits";
  /** An MCP config file that `setup` wrote, relative to the working directory (--mcp-config). */
  mcpConfig?: string;
  maxTurns: number;
  /** `resume` continues the previous step's session (--resume <its session id>); `fresh` starts a new one. */
  session: "fresh" | "resume";
  /** `off` sets MAX_THINKING_TOKENS=0 on every path, as a plain API agent would run. Default: Claude Code's own. */
  thinking?: "default" | "off";
  /**
   * `off` sets ENABLE_TOOL_SEARCH=false on every path, so every tool schema is
   * sent in full each call, as a custom API agent sends them. Default: what
   * `real-bill` does (unset direct, true behind a proxy).
   */
  toolSearch?: "inherit" | "off";
  /** Default ten minutes. */
  timeoutMs?: number;
};

export type GradeContext = {
  /** The working directory as the agent left it. */
  workdir: string;
  /** The final text of each step, in order. */
  replies: string[];
};

export type Grade = { pass: boolean; detail: string };

/** What a task file exports. The registry adds the weight. */
export type TaskDefinition = {
  id: string;
  /** The category this task stands for; the report groups by it. */
  workload: string;
  description: string;
  /** Write the fixture files into an empty directory. Same bytes every time. */
  setup(workdir: string): void;
  steps: Step[];
  /** Deterministic code only: run a test, look for a planted fact, read a log. Never a model. */
  grade(context: GradeContext): Grade;
};

/**
 * A registered task. `weight` is how much of real spend its workload stands
 * for, relative to the other tasks: a round draws tasks in proportion to it.
 * Weights are relative, not percentages; they need not add up to anything.
 */
export type Task = TaskDefinition & { weight: number };

/** Tokens one model was billed for, by class, summed over every step of a run. */
export type TokenClasses = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
};

export type ModelUsage = TokenClasses & {
  /** At MESH's published price list; null when the list has no price for the model. */
  usd: number | null;
};

export type MeshIdentity = {
  version: string;
  build: string;
  /** The binary or entry file that was started. */
  bin: string;
  /** "default": started in an empty home, so a fresh install's policy. "installed": this machine's ~/.mesh. */
  policy?: "default" | "installed";
};

type RowBase = {
  schema: 1;
  /** When the run started, ISO 8601 UTC. */
  at: string;
  /** Paths are compared within a round. */
  round: string;
  /** The task's place in its round, from 1. A weighted round can draw the same task twice. */
  draw: number;
  task: string;
  workload: string;
  path: PathName;
  phase: Phase;
  /** The model asked for. `usage` lists the models actually billed. */
  model: string;
  claudeVersion: string;
  mesh: MeshIdentity;
};

/** One task on one path in one phase. */
export type RunRow = RowBase & {
  kind: "run";
  usage: Record<string, ModelUsage>;
  /** Sum over models; null when any model was unpriced. */
  costUsd: number | null;
  turns: number;
  durationMs: number;
  pass: boolean;
  detail: string;
  /** Why the run did not complete, or null. */
  error: string | null;
};

/** The login hit its usage limit. Not a task failure. */
export type LimitRow = RowBase & {
  kind: "limit";
  message: string;
  /** When the limit lifts, if the message said; ISO 8601 UTC. */
  resetsAt: string | null;
};

export type Row = RunRow | LimitRow;
