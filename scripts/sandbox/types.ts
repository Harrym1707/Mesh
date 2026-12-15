/**
 * The sandbox loop's shared types: what a task is, and what one run records.
 */

/** How a request reaches the provider. */
export type BuiltInPath = "direct" | "passthrough" | "mesh";
/**
 * A built-in path; a rival, another tool on the same tasks, named `rival:<name>` (see rivals/); or
 * MESH with extra levers switched on, named `mesh+<lever>[+<lever>]` (see mesh.ts); or the
 * pass-through with helper agents on another model, named `helpers:<model id>` (see helpers.ts).
 */
export type PathName = BuiltInPath | `rival:${string}` | `mesh+${string}` | `helpers:${string}`;
export const ALL_PATHS: readonly BuiltInPath[] = ["direct", "passthrough", "mesh"];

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
  /**
   * Extra environment for the agent, the same on every path. `{workdir}` in a
   * value becomes the run's working directory. A path's own settings (the
   * proxy address) always win over these.
   */
  env?: Record<string, string>;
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
  /**
   * Write the fixture files into an empty directory. Same bytes every time,
   * except where a task puts the run's tag into content it controls (the
   * tool-heavy task's tool descriptions), so paths do not share a cache.
   */
  setup(workdir: string, run?: { tag?: string }): void;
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

/**
 * How the client was set up for a run. Rows taken under different conditions
 * are not comparable, so the report keeps them apart.
 */
export type Conditions = {
  /**
   * "natural": Claude Code's token reminder left as each path has it, with a
   * settling call at each change of path. "off": pinned off on every path.
   */
  tokenReminder: "natural" | "off";
  /** Each path's content carried its own tag, so paths did not share the provider's cache. */
  cacheTag: boolean;
  /** The client's own cache marks were taken out before every path (`--naive-agent`, see naive.ts). Absent: left in. */
  naive?: boolean;
};

/**
 * Schema 2. Schema 1 rows over-counted every resumed session (a resumed call
 * reports the session's running totals, and they were added up as if per
 * call), and their paths shared a cache. The report does not read them.
 */
export const ROW_SCHEMA = 2;

type RowBase = {
  schema: 2;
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
  conditions: Conditions;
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
  /**
   * On a rival's path: which tool and version, how it attaches, how its
   * processes were confined, and how many requests of its own making our back
   * proxy refused during the run (a sandwiched proxy only).
   */
  rival?: {
    name: string;
    version: string;
    kind: "transformer" | "proxy" | "hook" | "prompt";
    isolation: "sandbox-exec" | "none" | "not-needed";
    refused: number;
  };
  /**
   * On the mesh path: what MESH's own ledger recorded for this run. How many
   * requests it saw, and how many times each lever acted on one.
   */
  meshLedger?: { requests: number; levers: Record<string, number> };
};

/** The login hit its usage limit. Not a task failure. */
export type LimitRow = RowBase & {
  kind: "limit";
  message: string;
  /** When the limit lifts, if the message said; ISO 8601 UTC. */
  resetsAt: string | null;
};

export type Row = RunRow | LimitRow;
