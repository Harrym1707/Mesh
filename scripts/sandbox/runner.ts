/**
 * The sandbox loop: run each task on each path, twice back to back, grade it,
 * and append one line per run to runs.jsonl.
 *
 * What it writes: runs.jsonl under the out folder, and temporary working
 * folders that it removes. What it sends: nothing of its own. The only network
 * traffic is the `claude` calls themselves and MESH's and the pass-through's
 * forwarding of them. No telemetry.
 */
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import type http from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { freePort, settingsHash, startPassThrough } from "../lib/claude-harness.js";
import { SETTLE_STEP, claudeVersion, killGroup, runStep, type StepOutcome } from "./claude.js";
import { captureTo } from "./capture.js";
import {
  DEFAULT_RIVALS_DIR, RIVALS, findRival, isRivalPath, rivalNameOf, startRival,
  type RivalDefinition, type RivalIdentity, type RunningRival,
} from "./rivals/index.js";
import { helpersEnv, helpersModel, isHelpersPath } from "./helpers.js";
import { startNaiveFront, type NaiveFront } from "./naive.js";
import { identifyMesh, isVariantPath, readLedger, startMesh, variantLevers, type MeshTarget, type RunningMesh } from "./mesh.js";
import { THEO_PATH, theoChoose, theoJudge } from "./theo.js";
import { rng } from "./fixtures.js";
import { TASKS, drawTasks, selectTasks, weightedTasks } from "./tasks/index.js";
import {
  ALL_PATHS, PHASES,
  type LimitRow, type MeshIdentity, type ModelUsage, type PathName, type Phase, type Row, type RunRow, type Task, type TokenClasses,
} from "./types.js";
import { addUsage, limitWaitMs, ownTokens, priceTokens, totalCost, type Pricer } from "./usage.js";

export const DEFAULT_MODEL = "claude-haiku-4-5";
export const DEFAULT_OUT = join(homedir(), ".mesh-sandbox");
export const DEFAULT_MAX_RUNS_PER_HOUR = 40;
/** How many tasks a weighted round draws. With three paths and two phases, six draws are 36 runs. */
export const DEFAULT_PER_ROUND = 6;
const HOUR_MS = 60 * 60 * 1000;
/** This many runs in a row that could not complete means something is wrong: stop instead of spending on it. */
const MAX_CONSECUTIVE_ERRORS = 6;

export type RunnerOptions = {
  /** Exactly these tasks, once each, every round. Overrides the weighted draw and `all`. */
  tasks?: string[];
  /** Every registered task once a round, instead of the weighted draw. */
  all: boolean;
  /** How many tasks a weighted round draws. */
  perRound: number;
  /** Seeds the weighted draw, so a run's choice of tasks can be repeated. */
  seed?: number;
  paths: PathName[];
  rounds: number;
  loop: boolean;
  maxRunsPerHour: number;
  /** With the mesh+theo path: how many times each task is run for Theo to watch before he chooses. */
  theoPasses: number;
  claude: string;
  model: string;
  out: string;
  mesh: MeshTarget;
  /** As real-bill: set ENABLE_TOOL_SEARCH=true behind a proxy unless told not to. */
  toolSearch: boolean;
  json: boolean;
  dryRun: boolean;
  /** Opt-in: save every request through the pass-through, and what MESH sends on, redacted, in this folder. */
  capture?: string;
  /**
   * "natural" (default): leave Claude Code's token reminder as each path has
   * it, and make a settling call at each change of path. "off": pin it off on
   * every path and make no settling calls.
   */
  tokenReminder: "natural" | "off";
  /** Do not tag each path's content, so paths share the provider's cache as they did before. For diagnosis. */
  sharedCache: boolean;
  /** Take the client's own cache marks out before every path: an agent built without prompt caching. */
  naiveAgent: boolean;
};

export function defaultOptions(): RunnerOptions {
  return {
    all: false, perRound: DEFAULT_PER_ROUND, paths: [...ALL_PATHS], rounds: 1, loop: false, maxRunsPerHour: DEFAULT_MAX_RUNS_PER_HOUR, theoPasses: 1,
    claude: "claude", model: DEFAULT_MODEL, out: DEFAULT_OUT, mesh: { kind: "checkout" },
    toolSearch: true, json: false, dryRun: false, tokenReminder: "natural", sharedCache: false, naiveAgent: false,
  };
}

export const RUN_USAGE = `Usage: corepack pnpm sandbox [options]

  --tasks a,b               exactly these tasks, once each a round
  --all                     every task once a round
                            (default: each round draws tasks in proportion to their weights)
  --per-round N             how many tasks a weighted round draws (default ${DEFAULT_PER_ROUND})
  --seed N                  seed the weighted draw, to repeat a run's choice of tasks
  --paths direct,mesh       only these paths (default: direct,passthrough,mesh). A rival tool
                            is a path too: rival:<name> (${RIVALS.map((rival) => rival.name).join(", ")}).
                            helpers:<model id> is the pass-through with Claude Code's helper
                            agents on that model
  --rounds N                how many rounds (default 1)
  --loop                    rounds for ever, until stopped
  --max-runs-per-hour N     default ${DEFAULT_MAX_RUNS_PER_HOUR}; a run is one task on one path in one phase
  --theo-passes N           with the mesh+theo path: how many times each task is run for Theo to watch
                            before he chooses (default 1; he needs 20 requests with tools)
  --model <id>              default ${DEFAULT_MODEL}
  --claude <path>           default: claude on PATH
  --installed               test ~/.mesh/bin/mesh instead of this checkout
  --mesh-bin <path>         test another MESH build (a binary, or a main.ts / .js entry)
  --no-tool-search          do not set ENABLE_TOOL_SEARCH behind a proxy
  --out <dir>               where runs.jsonl lives (default ~/.mesh-sandbox)
  --dry-run                 print what would run and stop; calls nothing
  --capture <dir>           save each request through the pass-through, and what MESH sends
                            on, in <dir> (credentials and the account email redacted),
                            with hashes for comparing sessions: see sandbox:capture-diff
  --no-token-reminder       pin Claude Code's <total_tokens> reminder off on every path, instead
                            of settling each path with a throwaway call before measuring on it
  --naive-agent             take Claude Code's own cache marks out before every path, to stand in
                            for an agent built without prompt caching (not with the direct path)
  --shared-cache            diagnosis: do not tag each path's content (paths then share a cache)
  --json                    print the final report as JSON only
`;

function positiveInteger(name: string, value: string | undefined): number {
  const parsed = Number(value);
  if (value === undefined || !Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} needs a whole number of at least 1.`);
  return parsed;
}

export function parseRunnerArgs(argv: string[]): RunnerOptions {
  const options = defaultOptions();
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]!;
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${key} needs a value.`);
      index += 1;
      return next;
    };
    if (key === "--tasks") options.tasks = value().split(",").map((id) => id.trim()).filter((id) => id !== "");
    else if (key === "--paths") {
      const paths = value().split(",").map((path) => path.trim()).filter((path) => path !== "");
      for (const path of paths) {
        if (isRivalPath(path)) { findRival(rivalNameOf(path)); continue; } // fail now on a rival that does not exist
        if (isHelpersPath(path)) { helpersModel(path); continue; } // and on something that is not a model id
        if (path === THEO_PATH) continue; // MESH with what Theo chooses after watching (see theo.ts)
        if (isVariantPath(path)) { variantLevers(path); continue; } // and on a lever that does not exist
        if (!(ALL_PATHS as readonly string[]).includes(path)) {
          throw new Error(`No path is called ${path}. Paths: ${ALL_PATHS.join(", ")}, and rival:<name> for ${RIVALS.map((rival) => rival.name).join(", ")}, mesh+<lever> for MESH with a lever switched on, and helpers:<model id> for helper agents on another model.`);
        }
      }
      if (paths.length === 0) throw new Error("--paths needs at least one path.");
      options.paths = [...new Set(paths)] as PathName[];
    }
    else if (key === "--all") options.all = true;
    else if (key === "--per-round") options.perRound = positiveInteger(key, value());
    else if (key === "--seed") {
      const seed = Number(value());
      if (!Number.isInteger(seed)) throw new Error("--seed needs a whole number.");
      options.seed = seed;
    }
    else if (key === "--rounds") options.rounds = positiveInteger(key, value());
    else if (key === "--loop") options.loop = true;
    else if (key === "--max-runs-per-hour") options.maxRunsPerHour = positiveInteger(key, value());
    else if (key === "--theo-passes") options.theoPasses = positiveInteger(key, value());
    else if (key === "--model") options.model = value();
    else if (key === "--claude") options.claude = value();
    else if (key === "--installed") options.mesh = { kind: "installed" };
    else if (key === "--mesh-bin") options.mesh = { kind: "bin", path: value() };
    else if (key === "--no-tool-search") options.toolSearch = false;
    else if (key === "--out") options.out = resolve(value());
    else if (key === "--dry-run") options.dryRun = true;
    else if (key === "--capture") options.capture = resolve(value());
    else if (key === "--no-token-reminder") options.tokenReminder = "off";
    else if (key === "--shared-cache") options.sharedCache = true;
    else if (key === "--naive-agent") options.naiveAgent = true;
    else if (key === "--json") options.json = true;
    else throw new Error(`Unknown option ${key}.\n\n${RUN_USAGE}`);
  }
  selectTasks(options.tasks); // fail now on a task that does not exist
  return options;
}

/** Paths in a different order each round, so no path always goes first (and always pays for the cold cache). */
export function rotate<T>(items: readonly T[], by: number): T[] {
  if (items.length === 0) return [];
  const shift = ((by % items.length) + items.length) % items.length;
  return [...items.slice(shift), ...items.slice(0, shift)];
}

/** At most `limit` starts in any hour. */
export class HourlyBudget {
  private starts: number[] = [];
  constructor(private readonly limit: number, private readonly now: () => number, private readonly sleep: (ms: number) => Promise<void>) {}

  /** Wait until another run may start, then count it. Returns how long it waited. */
  async take(): Promise<number> {
    let waited = 0;
    for (;;) {
      const cutoff = this.now() - HOUR_MS;
      this.starts = this.starts.filter((at) => at > cutoff);
      if (this.starts.length < this.limit) break;
      const wait = this.starts[0]! + HOUR_MS - this.now() + 1000;
      waited += wait;
      await this.sleep(wait);
    }
    this.starts.push(this.now());
    return waited;
  }
}

export type RunnerDeps = {
  tasks: readonly Task[];
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  /** The source of the weighted draw: a number in [0, 1). Seeded in tests and by --seed. */
  random?: () => number;
  price?: Pricer;
  /** Replaced in tests, where no MESH is started. */
  startMesh: (target: MeshTarget, ledgerDir: string, live: Set<ChildProcess>, upstream?: string, levers?: string[]) => Promise<RunningMesh>;
  identifyMesh: (target: MeshTarget) => MeshIdentity;
  /** The rivals a `rival:<name>` path may name, where their installs live, and how one is started. */
  rivals: readonly RivalDefinition[];
  rivalsDir: string;
  startRival: typeof startRival;
  /** One cycle of Theo over what a sandbox MESH spooled. Replaced in tests. */
  theoChoose: typeof theoChoose;
  /** A later cycle of Theo, after each measured round: he judges his trial. Replaced in tests. */
  theoJudge: typeof theoJudge;
  /** Asked before every run; true stops the loop after the current run. */
  stopRequested: () => boolean;
  onRow?: (row: Row) => void;
};

export function defaultDeps(): RunnerDeps {
  return {
    tasks: TASKS,
    now: () => new Date(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    log: (line) => console.error(line),
    startMesh,
    identifyMesh,
    rivals: RIVALS,
    rivalsDir: DEFAULT_RIVALS_DIR,
    startRival,
    theoChoose,
    theoJudge,
    stopRequested: () => false,
  };
}

export type RunnerResult = {
  runs: number;
  limits: number;
  /** Why the runner stopped. */
  stopped: "finished" | "limit" | "errors" | "requested" | "settings-changed";
  message: string;
  mesh: MeshIdentity;
  settingsUntouched: boolean;
  out: string;
};

/** Everything a shutdown must undo. One per runner. */
export class Cleanup {
  readonly live = new Set<ChildProcess>();
  passThrough: http.Server | null = null;
  /** Only with --capture: the recording hop between MESH and the provider. */
  behindMesh: http.Server | null = null;
  readonly rivals: Array<{ stop(): void }> = [];
  mesh: { stop(): void } | null = null;
  root: string | null = null;
  private done = false;

  /** Stop MESH and the pass-through, kill only the process groups this runner started, remove its folders. */
  run(): void {
    if (this.done) return;
    this.done = true;
    this.mesh?.stop();
    for (const rival of this.rivals) { try { rival.stop(); } catch { /* already down */ } }
    for (const child of this.live) killGroup(child);
    this.live.clear();
    for (const server of [this.passThrough, this.behindMesh]) {
      if (server === null) continue;
      server.close();
      server.closeAllConnections();
    }
    if (this.root !== null) {
      removeSessionFolders(this.root);
      // A MESH that was just told to stop may still be writing its ledger: try again rather than fail the run.
      rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}

/**
 * Claude Code keeps a resumed session's transcript under
 * ~/.claude/projects/<the working folder's path with every other character
 * turned into "-">. A loop would leave thousands. Remove the ones for working
 * folders under our own temporary root (`folder` is the root or one working
 * folder in it), matched by that root's unique name, and nothing else.
 * Settings are not there and are not touched.
 */
export function removeSessionFolders(root: string, folder: string = root, projects = join(homedir(), ".claude", "projects")): void {
  const unique = basename(root);
  if (!/^mesh-sandbox-[A-Za-z0-9]{6,}$/.test(unique) || !folder.startsWith(root) || !existsSync(projects)) return;
  const prefix = folder.replace(/[^A-Za-z0-9]/g, "-");
  for (const entry of readdirSync(projects)) {
    if (entry.includes(unique) && (entry === prefix || entry.startsWith(`${prefix}-`))) {
      rmSync(join(projects, entry), { recursive: true, force: true });
    }
  }
}

const TAG_WORDS = [
  "amber", "birch", "cedar", "delta", "ember", "flint", "grove", "heron", "ivory", "jade", "kestrel", "lark", "maple", "north", "olive", "pine",
  "quartz", "river", "slate", "thorn", "umber", "violet", "willow", "yarrow", "zinc", "alder", "basil", "coral", "dune", "elm", "fern", "garnet",
];

/**
 * A fresh tag: six common words. Random, so two paths (or two rounds within
 * the cache's lifetime) never get the same one; words rather than hex, so
 * every tag is the same handful of tokens and no path's request is longer.
 */
export function newTag(pick: (max: number) => number = randomInt): string {
  return Array.from({ length: 6 }, () => TAG_WORDS[pick(TAG_WORDS.length)]!).join(" ");
}

type Attempt =
  | { kind: "run"; usage: Record<string, ModelUsage>; turns: number; pass: boolean; detail: string; error: string | null }
  | { kind: "limit"; message: string };

/** One task, start to finish, on one path: every step, then the grade. */
async function attempt(
  task: Task, workdir: string, options: RunnerOptions, pathEnv: Record<string, string>, cleanup: Cleanup, price: Pricer | undefined, tag: string | undefined,
  rival?: { prompt?: string; settingsFile?: string },
): Promise<Attempt> {
  const usage: Record<string, ModelUsage> = {};
  const replies: string[] = [];
  let turns = 0;
  let session: string | null = null;
  // What the session had reported before this step: a resumed call reports
  // the session's running totals, and only the difference is this step's.
  let reportedSoFar: Record<string, TokenClasses> | null = null;
  for (const [index, step] of task.steps.entries()) {
    const resume = step.session === "resume" ? session : null;
    if (step.session === "resume" && resume === null) {
      return { kind: "run", usage, turns, pass: false, detail: `step ${index + 1} was not run`, error: `step ${index + 1}: no session to resume` };
    }
    const outcome: StepOutcome = await runStep(
      options.claude,
      { model: options.model, workdir, step, resume, persistSession: task.steps[index + 1]?.session === "resume" || step.session === "resume", ...(tag !== undefined ? { tag } : {}), ...(rival !== undefined ? { rival } : {}) },
      pathEnv, cleanup.live, options.tokenReminder === "off",
    );
    if (outcome.kind === "limit") return outcome;
    addUsage(usage, priceTokens(ownTokens(outcome.tokens, resume !== null ? reportedSoFar : null, outcome.callTokens), price));
    reportedSoFar = outcome.tokens;
    turns += outcome.turns;
    if (outcome.kind === "error") {
      return { kind: "run", usage, turns, pass: false, detail: `step ${index + 1} of ${task.steps.length} did not complete`, error: `step ${index + 1}: ${outcome.error}` };
    }
    replies.push(outcome.reply);
    session = outcome.sessionId;
  }
  try {
    const grade = task.grade({ workdir, replies });
    return { kind: "run", usage, turns, pass: grade.pass, detail: grade.detail, error: null };
  } catch (error) {
    return { kind: "run", usage, turns, pass: false, detail: "the grader threw", error: `grader: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function emptyFolder(folder: string): void {
  for (const entry of readdirSync(folder)) rmSync(join(folder, entry), { recursive: true, force: true });
}

/** How a round is filled: a fixed list, every task, or a weighted draw. */
export function roundMode(options: RunnerOptions): "list" | "all" | "weighted" {
  return options.tasks !== undefined ? "list" : options.all ? "all" : "weighted";
}

export function planLines(options: RunnerOptions, registry: readonly Task[]): string[] {
  const mode = roundMode(options);
  const fixed = mode === "list" ? selectTasks(options.tasks, registry) : weightedTasks(registry);
  const perRunSet = options.paths.length * PHASES.length;
  const totalWeight = registry.reduce((sum, task) => sum + task.weight, 0);
  const taskCount = mode === "weighted" ? options.perRound : fixed.length;
  const perRound = taskCount * perRunSet;
  // A weighted round's calls depend on the draw; give the expectation.
  const calls = mode === "weighted"
    ? Math.round(registry.reduce((sum, task) => sum + task.steps.length * task.weight, 0) / totalWeight * taskCount * perRunSet)
    : fixed.reduce((sum, task) => sum + task.steps.length, 0) * perRunSet;
  return [
    mode === "weighted"
      ? `tasks    ${options.perRound} a round, drawn by weight: ${weightedTasks(registry).map((task) => `${task.id} ${task.weight}`).join(", ")} (of ${totalWeight})` +
        (options.seed !== undefined ? `, seed ${options.seed}` : "")
      : `tasks    ${fixed.map((task) => task.id).join(", ")}${mode === "all" ? " (--all: each once a round)" : ""}`,
    `paths    ${options.paths.join(", ")} (order rotates each round)`,
    `rounds   ${options.loop ? "for ever (--loop)" : options.rounds}`,
    `a round  ${perRound} runs, ${mode === "weighted" ? "about " : ""}${calls} claude calls; at most ${options.maxRunsPerHour} runs an hour` +
      (perRound > options.maxRunsPerHour ? `, so a round takes over ${Math.floor(perRound / options.maxRunsPerHour)} hour(s)` : ""),
    options.tokenReminder === "natural" && options.paths.length > 1
      ? `settling one throwaway call (about 500 tokens) at each change of path, not recorded as a run`
      : `settling none${options.tokenReminder === "off" ? ": the token reminder is pinned off on every path" : ""}`,
    `model    ${options.model}`,
    `out      ${join(options.out, "runs.jsonl")}`,
  ];
}

/**
 * Run the loop. Returns when the rounds are done, the login hits its limit
 * (without --loop), too many runs in a row fail, or a stop is requested.
 * `cleanup.run()` is the caller's to call (the CLI also calls it on a signal).
 */
export async function runSandbox(options: RunnerOptions, cleanup: Cleanup, overrides: Partial<RunnerDeps> = {}): Promise<RunnerResult> {
  const deps: RunnerDeps = { ...defaultDeps(), ...overrides };
  const mode = roundMode(options);
  const listed = mode === "list" ? selectTasks(options.tasks, deps.tasks) : weightedTasks(deps.tasks);
  const random = deps.random ?? (options.seed !== undefined ? rng(options.seed) : Math.random);
  const settingsBefore = settingsHash();
  const mesh = deps.identifyMesh(options.mesh);
  const version = claudeVersion(options.claude);
  const runsFile = join(options.out, "runs.jsonl");
  mkdirSync(options.out, { recursive: true });
  // The real path: it is what Claude Code sees as its working directory.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mesh-sandbox-")));
  cleanup.root = root;

  // real-bill's tool-search handling: behind any proxy Claude Code sends every
  // tool definition in full unless this is set, so it is set on both proxied
  // paths and left alone on the direct one.
  const proxyEnv: Record<string, string> = options.toolSearch ? { ENABLE_TOOL_SEARCH: "true" } : {};
  const pathEnv: Record<string, Record<string, string>> = { direct: {}, passthrough: {}, mesh: {} };
  // With --naive-agent, the address of the cache-mark-removing proxy in front of a path; otherwise nothing.
  let naive: (path: PathName) => Record<string, string> = () => ({});
  const proxy: { mesh: RunningMesh | null } = { mesh: null };
  // The proxy address goes into the child's environment only. Nothing here
  // writes ~/.claude/settings.json; the hash check below proves it.
  if (options.paths.some((path) => path === "passthrough" || isHelpersPath(path))) {
    const port = await freePort();
    cleanup.passThrough = await startPassThrough(port, options.capture !== undefined ? { onExchange: captureTo(options.capture, "passthrough") } : {});
    pathEnv.passthrough = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ...proxyEnv };
    for (const path of options.paths) if (isHelpersPath(path)) pathEnv[path] = { ...pathEnv.passthrough, ...helpersEnv(path) };
  }
  let behindMesh: string | undefined;
  if (options.capture !== undefined && options.paths.includes("mesh")) {
    // What MESH sends on, recorded the same way, so it can be set beside what
    // the plain pass-through sent for the same task.
    const port = await freePort();
    cleanup.behindMesh = await startPassThrough(port, { onExchange: captureTo(options.capture, "mesh-upstream") });
    behindMesh = `http://127.0.0.1:${port}`;
  }
  const bringUpMesh = async (): Promise<void> => {
    proxy.mesh = await deps.startMesh(options.mesh, join(root, "ledger"), cleanup.live, behindMesh);
    cleanup.mesh = proxy.mesh;
    pathEnv.mesh = { ANTHROPIC_BASE_URL: proxy.mesh.url, ...proxyEnv };
  };
  if (options.paths.includes("mesh")) await bringUpMesh();

  // MESH with extra levers switched on: one more MESH per `mesh+…` path, each in an empty home of its own.
  const variants = new Map<string, RunningMesh>();
  for (const [index, path] of options.paths.entries()) {
    if (!isVariantPath(path)) continue;
    // Theo's MESH starts on the default policy: what he adds comes after he has watched (below).
    const running = await deps.startMesh(options.mesh, join(root, "variants", String(index), "ledger"), cleanup.live, undefined, path === THEO_PATH ? [] : variantLevers(path));
    cleanup.rivals.push(running);
    variants.set(path, running);
    pathEnv[path] = { ANTHROPIC_BASE_URL: running.url, ...proxyEnv };
  }

  // Rivals: other tools as extra paths. One that cannot be started is not a
  // reason to stop; its runs are recorded as errors and the other paths go on.
  const rivals = new Map<string, { running: RunningRival } | { failed: string; identity: RivalIdentity }>();
  for (const path of options.paths) {
    if (!isRivalPath(path)) continue;
    const rival = findRival(rivalNameOf(path), deps.rivals);
    try {
      const running = await deps.startRival(rival, {
        runtimeDir: join(root, "rivals", rival.name), installDir: join(deps.rivalsDir, rival.name), live: cleanup.live,
      });
      cleanup.rivals.push(running);
      rivals.set(path, { running });
      // A rival is behind a proxy of ours like the other proxied paths, so it gets the same tool-search setting.
      pathEnv[path] = { ...proxyEnv, ...running.env };
    } catch (error) {
      const failed = `${path} did not start: ${error instanceof Error ? error.message : String(error)}`;
      deps.log(`  ${failed}`);
      rivals.set(path, { failed, identity: { name: rival.name, version: "unknown", kind: rival.kind, isolation: "none" } });
    }
  }

  // --naive-agent: a proxy of ours in front of every path takes the client's cache marks out.
  const naiveFronts: NaiveFront[] = [];
  if (options.naiveAgent) {
    if (options.paths.includes("direct")) throw new Error("--naive-agent cannot be used with the direct path: every path goes through a proxy of ours that removes the cache marks. Compare against passthrough.");
    const behind: Record<string, string> = {};
    const frontOf: Record<string, string> = {};
    for (const path of options.paths) {
      const address = pathEnv[path]?.ANTHROPIC_BASE_URL;
      if (address === undefined) continue; // a rival that did not start
      behind[path] = address;
      // Asked on every request: MESH may be restarted on another port.
      const front = await startNaiveFront(await freePort(), () => (path === "mesh" && proxy.mesh !== null ? proxy.mesh.url : behind[path]!));
      frontOf[path] = front.url;
      naiveFronts.push(front);
      cleanup.rivals.push(front);
    }
    naive = (path): Record<string, string> => (frontOf[path] !== undefined ? { ANTHROPIC_BASE_URL: frontOf[path]! } : {});
  }

  const budget = new HourlyBudget(options.maxRunsPerHour, () => deps.now().getTime(), deps.sleep);
  const invocation = `${deps.now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${randomBytes(2).toString("hex")}`;
  const write = (row: Row): void => {
    appendFileSync(runsFile, `${JSON.stringify(row)}\n`);
    deps.onRow?.(row);
  };

  const conditions = { tokenReminder: options.tokenReminder, cacheTag: !options.sharedCache, ...(options.naiveAgent ? { naive: true } : {}) };
  // The path the last claude session of ours ran on: Claude Code's next
  // session still behaves as on that one (see SETTLE_STEP).
  let settledOn: PathName | null = null;
  let runs = 0;
  let limits = 0;
  let consecutiveErrors = 0;
  let stopped: RunnerResult["stopped"] = "finished";
  let message = "";

  // Theo's path. He cannot choose before he has seen traffic, so each task is
  // run through his MESH once first. Those runs are not recorded: they are
  // what he watches, not what is measured. Then one cycle of Theo runs over
  // what MESH spooled, and what he chose goes into that MESH's policy.
  const theoMesh = variants.get(THEO_PATH);
  if (theoMesh?.ledgerDir !== undefined) {
    const watched = [...new Set(mode === "weighted" ? weightedTasks(deps.tasks) : listed)];
    const env = { ...(pathEnv[THEO_PATH] ?? {}), ...naive(THEO_PATH) };
    const passes = options.theoPasses;
    deps.log(`  theo: watching ${passes === 1 ? "one pass" : `${passes} passes`} of ${watched.map((task) => task.id).join(", ")} before choosing (not recorded)`);
    let seen = 0;
    let incomplete = 0;
    watching: for (let pass = 0; pass < passes; pass += 1) {
      for (const task of watched) {
        if (deps.stopRequested()) break watching;
        await budget.take();
        const workdir = mkdtempSync(join(root, `${task.id}-watch-`));
        try {
          const tag = options.sharedCache ? undefined : newTag();
          task.setup(workdir, tag !== undefined ? { tag } : {});
          if (options.tokenReminder === "natural" && settledOn !== THEO_PATH) {
            await runStep(options.claude, { model: options.model, workdir, step: SETTLE_STEP, resume: null, persistSession: false }, env, cleanup.live);
          }
          settledOn = THEO_PATH;
          const watchedRun = await attempt(task, workdir, options, env, cleanup, deps.price, tag);
          if (watchedRun.kind === "limit") { deps.log(`  theo: the login reached its usage limit while he was watching (${watchedRun.message})`); break watching; }
          seen += 1;
          if (watchedRun.error !== null) {
            incomplete += 1;
            deps.log(`  theo: WARNING a watching run of ${task.id} did not complete (${watchedRun.error}); he saw only part of it`);
          }
        } finally {
          removeSessionFolders(root, workdir);
          rmSync(workdir, { recursive: true, force: true });
        }
      }
    }
    // He runs as `mesh start` runs him (recommend, nothing to replay), offers a
    // live trial of what he found, and the sandbox accepts it as a user would.
    const choice = await deps.theoChoose(theoMesh.ledgerDir);
    const chosenAt = deps.now().toISOString();
    for (const line of choice.report.split("\n")) deps.log(`  theo: ${line}`);
    for (const candidate of choice.queue) deps.log(`  theo: queued ${candidate.lever}: ${candidate.rationale}`);
    for (const offer of choice.offers) deps.log(`  theo: offered a live trial, accepted here as a user would: ${offer.message}`);
    deps.log(choice.applied.length > 0
      ? `  theo: on trial in his MESH for the measured rounds: ${choice.applied.map((lever) => lever.lever).join(", ")}`
      : `  theo: WARNING he offered nothing that could be tried from what he saw, so ${THEO_PATH} runs MESH's defaults: its figures say nothing about Theo.` +
        (incomplete > 0 ? " Watching runs did not complete." : " He needs 20 requests with tools to call a tool unused: try --theo-passes 2, or more tasks."));
    // What he chose, kept beside the runs: tools appear as keyed hashes only.
    appendFileSync(join(options.out, "theo-choices.jsonl"), `${JSON.stringify({ at: chosenAt, invocation, watched: seen, incomplete, queue: choice.queue, offers: choice.offers, applied: choice.applied })}\n`);
  }

  rounds: for (let round = 1; options.loop || round <= options.rounds; round += 1) {
    const roundId = `${invocation}-r${round}`;
    // A round is the listed tasks, every task, or (the default) a draw in
    // proportion to the registry's weights, so samples pile up where spend is.
    const tasks = mode === "weighted" ? drawTasks(deps.tasks, options.perRound, random) : listed;
    if (mode === "weighted") deps.log(`  r${round} drew: ${tasks.map((task) => task.id).join(", ")}`);
    for (const [slot, task] of tasks.entries()) {
      for (const path of rotate(options.paths, round - 1)) {
        // One working folder for both phases: the folder's path is part of the
        // request, so the repeat can only find a warm cache at the same path.
        // Its contents are wiped and written afresh before each phase.
        const workdir = mkdtempSync(join(root, `${task.id}-`));
        // One tag for both phases too: this path's first run writes cache
        // entries no other path can read, and its repeat run reads exactly those.
        const tag = options.sharedCache ? undefined : newTag();
        for (const phase of PHASES) {
          if (deps.stopRequested()) { stopped = "requested"; message = "Stopped on request."; break rounds; }
          const waited = await budget.take();
          if (waited > 0) deps.log(`  (waited ${Math.round(waited / 60000)} min for the hourly budget of ${options.maxRunsPerHour} runs)`);
          if (path === "mesh" && proxy.mesh !== null && !(await proxy.mesh.healthy())) {
            deps.log("  MESH stopped answering; starting it again.");
            proxy.mesh.stop();
            await bringUpMesh();
          }
          emptyFolder(workdir);
          task.setup(workdir, tag !== undefined ? { tag } : {});
          const started = deps.now();
          const base = {
            schema: 2 as const, at: started.toISOString(), round: roundId, draw: slot + 1, task: task.id, workload: task.workload,
            path, phase: phase as Phase, model: options.model, claudeVersion: version, mesh, conditions,
          };
          const rival = rivals.get(path);
          if (rival !== undefined && "failed" in rival) {
            // Recorded, not run: no call is made on a path whose tool is not there.
            const row: RunRow = {
              ...base, kind: "run", usage: {}, costUsd: null, turns: 0, durationMs: 0, pass: false,
              detail: "the rival did not start", error: rival.failed, rival: { ...rival.identity, refused: 0 },
            };
            write(row);
            runs += 1;
            deps.log(`  ${roundId.split("-").pop()} ${task.id.padEnd(15)} ${path.padEnd(11)} ${phase.padEnd(6)} ERROR ${rival.failed}`);
            continue;
          }
          const refusedBefore = rival?.running.refused() ?? 0;
          let settleLimit: string | null = null;
          if (options.tokenReminder === "natural" && settledOn !== path) {
            const settled = await runStep(
              options.claude, { model: options.model, workdir, step: SETTLE_STEP, resume: null, persistSession: false }, { ...(pathEnv[path] ?? {}), ...naive(path) }, cleanup.live,
            );
            if (settled.kind === "limit") settleLimit = settled.message;
          }
          settledOn = path;
          const ledgerDir = path === "mesh" ? proxy.mesh?.ledgerDir : variants.get(path)?.ledgerDir;
          const ledgerFrom = ledgerDir !== undefined ? readLedger(ledgerDir).lines : 0;
          const result = settleLimit !== null
            ? { kind: "limit" as const, message: settleLimit }
            : await attempt(
              task, workdir, options, { ...(pathEnv[path] ?? {}), ...naive(path) }, cleanup, deps.price, tag,
              rival === undefined ? undefined : {
                ...(rival.running.prompt !== undefined ? { prompt: rival.running.prompt } : {}),
                ...(rival.running.settingsFile !== undefined ? { settingsFile: rival.running.settingsFile } : {}),
              },
            );

          if (result.kind === "limit") {
            // The login's usage limit is not the task failing: record it as what it is.
            const { waitMs, resetsAt } = limitWaitMs(result.message, deps.now());
            const row: LimitRow = { ...base, kind: "limit", message: result.message, resetsAt: resetsAt?.toISOString() ?? null };
            write(row);
            limits += 1;
            if (!options.loop) {
              stopped = "limit";
              message = `Stopped: the Claude login is at its usage limit (${result.message}). Nothing was recorded as a failure. Run again after the reset.`;
              break rounds;
            }
            deps.log(`  usage limit: ${result.message}`);
            deps.log(`  sleeping ${Math.round(waitMs / 60000)} min${resetsAt !== null ? ` (until ${resetsAt.toISOString()})` : " (no reset time given)"}, then starting a new round`);
            await deps.sleep(waitMs);
            // The caches are cold again and this round's pairs are broken, so
            // what is left of the round is abandoned rather than resumed.
            continue rounds;
          }

          const row: RunRow = {
            ...base, kind: "run", usage: result.usage, costUsd: totalCost(result.usage), turns: result.turns,
            durationMs: deps.now().getTime() - started.getTime(), pass: result.pass, detail: result.detail, error: result.error,
          };
          if (rival !== undefined) row.rival = { ...rival.running.identity, refused: rival.running.refused() - refusedBefore };
          if (ledgerDir !== undefined) {
            // MESH writes a request's ledger line as its answer finishes: read until the count stops moving.
            let seen = readLedger(ledgerDir, ledgerFrom);
            for (let tries = 0; tries < 5; tries += 1) {
              await new Promise((done) => setTimeout(done, 150));
              const again = readLedger(ledgerDir, ledgerFrom);
              const settled = again.requests === seen.requests;
              seen = again;
              if (settled) break;
            }
            row.meshLedger = { requests: seen.requests, levers: seen.levers };
          }
          write(row);
          runs += 1;
          deps.log(
            `  ${roundId.split("-").pop()} ${task.id.padEnd(15)} ${path.padEnd(11)} ${phase.padEnd(6)} ` +
            `${row.error !== null ? "ERROR" : row.pass ? "pass " : "FAIL "} ` +
            `${row.costUsd === null ? "unpriced " : `$${row.costUsd.toFixed(5)}`} ${String(row.turns).padStart(2)} turns ` +
            `${(row.durationMs / 1000).toFixed(0).padStart(3)}s  ${row.error ?? row.detail}`,
          );
          consecutiveErrors = row.error === null ? 0 : consecutiveErrors + 1;
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            stopped = "errors";
            message = `Stopped: ${MAX_CONSECUTIVE_ERRORS} runs in a row could not complete. Last error: ${row.error}`;
            break rounds;
          }
        }
        removeSessionFolders(root, workdir);
        rmSync(workdir, { recursive: true, force: true });
      }
    }
    // Theo runs again after each round, as he would every few minutes beside
    // `mesh start`: once his trial has covered its requests he keeps the lever
    // or takes it out, on what the ledger shows.
    if (theoMesh?.ledgerDir !== undefined) {
      const verdict = await deps.theoJudge(theoMesh.ledgerDir);
      for (const line of verdict.report.split("\n")) {
        if (/^(ON TRIAL|TRIAL PASSED|TRIAL ENDED|RESTORED|ROLLED BACK)/.test(line)) deps.log(`  theo after r${round}: ${line}`);
      }
      if (verdict.outcomes.length > 0) {
        appendFileSync(join(options.out, "theo-choices.jsonl"), `${JSON.stringify({ at: deps.now().toISOString(), invocation, afterRound: round, outcomes: verdict.outcomes, onTrial: verdict.onTrial })}\n`);
      }
    }
    if (settingsHash() !== settingsBefore) {
      stopped = "settings-changed";
      message = "Stopped: ~/.claude/settings.json changed while the sandbox was running. The sandbox does not write it; investigate.";
      break;
    }
  }

  const settingsUntouched = settingsHash() === settingsBefore;
  if (!settingsUntouched && stopped !== "settings-changed") {
    stopped = "settings-changed";
    message = "~/.claude/settings.json changed while the sandbox was running. The sandbox does not write it; investigate.";
  }
  if (options.naiveAgent) {
    const requests = naiveFronts.reduce((sum, front) => sum + front.stats.requests, 0);
    const marks = naiveFronts.reduce((sum, front) => sum + front.stats.marksRemoved, 0);
    deps.log(`  naive agent: ${marks} cache mark${marks === 1 ? "" : "s"} taken out of ${requests} model call${requests === 1 ? "" : "s"}`);
  }
  return { runs, limits, stopped, message, mesh, settingsUntouched, out: options.out };
}
