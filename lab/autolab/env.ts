/**
 * The real outside world for the lab: git worktrees, the build and test
 * commands, the sandbox as a child process, the brain's dead-ends page and
 * publishing a branch.
 *
 * Everything long-running is a child process awaited without blocking, so a
 * worker's heartbeat keeps going while a test suite or a sandbox round runs.
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRunsFile } from "../../scripts/sandbox/report.js";
import { TASKS } from "../../scripts/sandbox/tasks/index.js";
import type { Row } from "../../scripts/sandbox/types.js";
import { createAgentRunner } from "./agent-runner.js";
import type { Experiment } from "./knowledge.js";
import type { CheckResult, PipelineDeps, SandboxResult } from "./pipeline.js";
import { autolabHome } from "./store.js";

/** The checkout this code runs from: the lab's trusted copy of the repository, and of the sandbox. */
export function labRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** Run a command to completion without blocking the event loop. Never throws. */
function run(command: string, args: string[], cwd: string, timeoutMs: number): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, CI: "1", FORCE_COLOR: "0" } },
      (error, stdout, stderr) => resolve({ ok: error === null, output: `${stdout}\n${stderr}`.trim() }));
  });
}

const tail = (text: string, lines = 12): string => text.split("\n").slice(-lines).join("\n").slice(-1_500);

async function prepared(root: string): Promise<{ ok: boolean; detail: string }> {
  const install = await run("corepack", ["pnpm", "install", "--frozen-lockfile"], root, 600_000);
  if (!install.ok) return { ok: false, detail: `install: ${tail(install.output)}` };
  const build = await run("corepack", ["pnpm", "build"], root, 600_000);
  return build.ok ? { ok: true, detail: "" } : { ok: false, detail: `build: ${tail(build.output)}` };
}

/** Where the sandbox keeps the rows of runs made by hand (`corepack pnpm sandbox`). */
export const handSandboxOut = (): string => process.env.MESH_SANDBOX_OUT ?? join(homedir(), ".mesh-sandbox");
/** Where the lab keeps the rows of its own sandbox calls: one folder per arm. */
export const labSandboxHome = (): string => join(autolabHome(), "sandbox");

/** The knowledge base beside the product repository, or wherever MESH_BRAIN_DIR says. */
export function brainDirectory(root: string = labRoot()): string | undefined {
  const named = process.env.MESH_BRAIN_DIR;
  if (named !== undefined && named !== "") return existsSync(named) ? named : undefined;
  try {
    const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const brain = join(dirname(common), "..", "brain");
    return existsSync(join(brain, "INDEX.md")) ? brain : undefined;
  } catch {
    return undefined;
  }
}

export const DEAD_ENDS_PAGE = "product/lab-dead-ends.md";

const DEAD_ENDS_HEADER = (date: string): string => `---
title: Lab dead ends — levers the sandbox judged and did not pass
updated: ${date}
status: current
sources:
  - written by the lab's loop (lab/autolab, branch lab/autonomous-lab), one entry per failed experiment
  - each entry names its experiment in the store ~/.mesh-autolab/autolab.db and the branch it was built on
  - decisions/2026-11-29-lab-works-from-sandbox-results.md
---

# Lab dead ends

Every lever the lab built and the sandbox did not pass, with the judge's
numbers, so it is not tried again without new evidence. Each figure is the
median of (MESH minus pass-through) over pass-through within a sandbox round,
with its interquartile range and the number of like-for-like pairs; costs are
API-rate equivalents of the provider's own token counts (SANDBOX, not an
invoice). Older dead ends, from before the sandbox, are in
[research-dead-ends.md](research-dead-ends.md).

"Failed" means the sandbox showed no saving beyond the noise, a higher cost
somewhere, or a lower pass rate. "Not shown" means it could not tell the
candidate from main in the rounds allowed.
`;

/** Append one entry to the dead-ends page and commit that file alone in the brain. Returns where it went. */
export function writeDeadEnd(directory: string | undefined, markdown: string, date: string, fallback: string): { path: string; note: string } {
  if (directory === undefined) {
    mkdirSync(dirname(fallback), { recursive: true });
    writeFileSync(fallback, `${existsSync(fallback) ? readFileSync(fallback, "utf8") : ""}\n${markdown}`);
    return { path: fallback, note: "the brain was not found, so the entry was kept in the lab's own folder; file it in the brain by hand" };
  }
  const path = join(directory, DEAD_ENDS_PAGE);
  mkdirSync(dirname(path), { recursive: true });
  const before = existsSync(path) ? readFileSync(path, "utf8") : DEAD_ENDS_HEADER(date);
  writeFileSync(path, `${before.replace(/^updated: .*$/m, `updated: ${date}`).trimEnd()}\n\n${markdown}`);
  try {
    git(directory, ["add", "--", DEAD_ENDS_PAGE]);
    git(directory, ["commit", "--quiet", "-m", `${date}: lab dead end recorded by the autolab judge`, "--", DEAD_ENDS_PAGE]);
    return { path, note: "appended and committed in the brain (not pushed)" };
  } catch (error) {
    return { path, note: `appended; the commit in the brain did not go through (${error instanceof Error ? error.message.slice(0, 160) : String(error)})` };
  }
}

/** One section of a Markdown page: from its heading to the next of the same level. */
export function section(text: string, heading: string): string | undefined {
  const start = text.startsWith(heading) ? 0 : text.indexOf(`\n${heading}`);
  if (start < 0) return undefined;
  const end = text.indexOf("\n## ", start + heading.length);
  return text.slice(start, end < 0 ? undefined : end).trim().slice(0, 10_000);
}

/**
 * From rows made by hand: for each workload, those of the newest checkout build
 * that ran default MESH on it. The newest build overall will not do: a session
 * that only measured another path (`mesh+theo`, one lever) has no default rows.
 */
export function newestDefaultMesh(rows: Row[]): Row[] {
  const checkouts = rows.filter((row) => row.mesh.build.startsWith("checkout@") && row.conditions.naive !== true)
    .sort((left, right) => left.at.localeCompare(right.at));
  const newest = new Map<string, string>();
  for (const row of checkouts) if (row.kind === "run" && row.path === "mesh") newest.set(row.workload, row.mesh.build);
  return checkouts.filter((row) => newest.get(row.workload) === row.mesh.build);
}

function runsFiles(): { hand: string; arms: { name: string; file: string }[] } {
  const home = labSandboxHome();
  const arms = existsSync(home)
    ? readdirSync(home).map((name) => ({ name, file: join(home, name, "runs.jsonl") })).filter((entry) => existsSync(entry.file))
    : [];
  return { hand: join(handSandboxOut(), "runs.jsonl"), arms };
}

export type RealEnvOptions = {
  /** The branch experiments start from and pull requests target. */
  baseBranch?: string;
  remote?: string;
  model?: string;
  /** Stands in for the `claude` binary in sandbox runs, for an offline check of the wiring. Also MESH_AUTOLAB_CLAUDE. */
  claude?: string;
};

export function realDeps(options: RealEnvOptions = {}): PipelineDeps {
  const root = labRoot();
  const home = autolabHome();
  const remote = options.remote ?? "origin";
  const baseBranch = options.baseBranch ?? "main";
  const worktrees = join(home, "worktrees");
  const baselines = join(home, "baselines");
  const claude = options.claude ?? process.env.MESH_AUTOLAB_CLAUDE;

  return {
    repositoryRoot: root,
    runAgent: createAgentRunner({
      logPath: (task) => join(home, "logs", `${task.id}-attempt${task.attempts}.md`),
      ...(options.model ? { model: options.model } : {}),
    }),

    baselineRef: () => {
      try { git(root, ["fetch", "--quiet", remote, baseBranch]); } catch { /* offline: use what is already fetched */ }
      return git(root, ["rev-parse", `${remote}/${baseBranch}`]);
    },

    createWorktree: (experimentId, baselineRef) => {
      mkdirSync(worktrees, { recursive: true });
      const worktree = join(worktrees, experimentId);
      const branch = `autolab/${experimentId}`;
      if (!existsSync(worktree)) git(root, ["worktree", "add", "--quiet", "-b", branch, worktree, baselineRef]);
      return { worktree, branch };
    },

    headRef: (worktree) => git(worktree, ["rev-parse", "HEAD"]),
    isClean: (worktree) => git(worktree, ["status", "--porcelain"]) === "",
    changedFiles: (worktree, baselineRef) => git(worktree, ["diff", "--name-only", `${baselineRef}..HEAD`]).split("\n").filter((line) => line !== ""),

    runChecks: async (worktree, heartbeat): Promise<CheckResult[]> => {
      const checks: CheckResult[] = [];
      heartbeat();
      const ready = await prepared(worktree);
      checks.push({ name: "install and build", ok: ready.ok, detail: ready.detail });
      if (!ready.ok) return checks;
      heartbeat();
      const types = await run("corepack", ["pnpm", "typecheck"], worktree, 600_000);
      checks.push({ name: "typecheck", ok: types.ok, detail: types.ok ? "" : tail(types.output) });
      heartbeat();
      // Some tests drive real git and take about five seconds under load, vitest's own limit
      // for one test. A slow machine must not read as a broken branch.
      const tests = await run("npx", ["vitest", "run", "--testTimeout=30000"], worktree, 1_500_000);
      checks.push({ name: "tests", ok: tests.ok, detail: tail(tests.output, 6) });
      heartbeat();
      return checks;
    },

    baselineCheckout: async (ref, heartbeat) => {
      mkdirSync(baselines, { recursive: true });
      const checkout = join(baselines, ref.slice(0, 12));
      const marker = join(checkout, ".autolab-ready");
      if (!existsSync(checkout)) git(root, ["worktree", "add", "--quiet", "--detach", checkout, ref]);
      if (!existsSync(marker)) {
        heartbeat();
        const ready = await prepared(checkout);
        if (!ready.ok) throw new Error(`Main at ${ref} does not build: ${ready.detail}`);
        writeFileSync(marker, new Date().toISOString());
      }
      return checkout;
    },

    meshEntry: (checkout) => join(checkout, "packages/cli/src/main.ts"),

    sandboxTasks: () => TASKS.map((task) => ({ id: task.id, workload: task.workload, weight: task.weight })),

    sandboxStamp: () => {
      const { hand, arms } = runsFiles();
      return [hand, ...arms.map((entry) => entry.file)].map((file) => {
        try { const stat = statSync(file); return `${file}:${stat.size}:${Math.round(stat.mtimeMs)}`; } catch { return `${file}:none`; }
      }).join("|");
    },

    // The pass-through path costs the same whichever MESH build ran beside it, so
    // the bill is read from every row there is. "What MESH does today" is read
    // from the lab's own rows of main when it has any; otherwise from the newest
    // build that was run by hand from a checkout (by convention, main).
    sandboxRows: () => {
      const { hand, arms } = runsFiles();
      const handRows = readRunsFile(hand).rows;
      const armRows = arms.map((entry) => ({ ...entry, rows: readRunsFile(entry.file).rows }));
      const rows: Row[] = [...handRows, ...armRows.flatMap((entry) => entry.rows)];
      const mains = armRows.filter((entry) => entry.name.startsWith("main-") && entry.rows.length > 0)
        .sort((left, right) => (left.rows.at(-1)!.at).localeCompare(right.rows.at(-1)!.at));
      let meshRows: Row[] = mains.at(-1)?.rows ?? [];
      if (meshRows.length === 0) meshRows = newestDefaultMesh(handRows);
      return { rows, meshRows, sources: [hand, ...arms.map((entry) => entry.file)].filter((file) => existsSync(file)) };
    },

    armDirectory: (name) => join(labSandboxHome(), name),
    armRows: (directory) => readRunsFile(join(directory, "runs.jsonl")).rows,

    // The lab's own copy of the sandbox (this checkout's scripts/sandbox), pointed
    // at the build under test. Real graded tasks, real model calls on the login.
    // Two paths only: the plain pass-through and MESH, which is what the judge compares.
    runSandbox: (request, heartbeat) => new Promise<SandboxResult>((resolve) => {
      mkdirSync(request.out, { recursive: true, mode: 0o700 });
      const args = [
        "--import", "tsx", join(root, "scripts/sandbox/run.ts"),
        "--mesh-bin", request.meshBin, "--tasks", request.tasks.join(","), "--paths", "passthrough,mesh",
        "--rounds", String(request.rounds), "--model", request.model, "--max-runs-per-hour", String(request.maxRunsPerHour),
        "--out", request.out, "--json",
        ...(claude !== undefined && claude !== "" ? ["--claude", claude] : []),
      ];
      let output = "";
      let settled = false;
      const child = spawn(process.execPath, args, { cwd: root, env: process.env, stdio: ["ignore", "ignore", "pipe"] });
      const beat = setInterval(heartbeat, 15_000);
      const finish = (result: SandboxResult): void => {
        if (settled) return;
        settled = true;
        clearInterval(beat);
        resolve(result);
      };
      child.stderr.on("data", (chunk: Buffer) => { output = `${output}${chunk.toString("utf8")}`.slice(-8_000); });
      child.on("error", (error) => finish({ stopped: "failed", message: `the sandbox could not be started: ${error.message}` }));
      child.on("close", (code) => {
        // The sandbox's own exit codes: 0 finished, 2 stopped at the usage limit, 1 anything else.
        if (code === 0) { finish({ stopped: "finished", message: "" }); return; }
        if (code === 2) {
          const limit = readRunsFile(join(request.out, "runs.jsonl")).rows.filter((row) => row.kind === "limit").at(-1);
          finish({ stopped: "limit", message: limit?.kind === "limit" ? limit.message : "the login reached its usage limit", ...(limit?.kind === "limit" && limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) });
          return;
        }
        finish({ stopped: "failed", message: `the sandbox exited with code ${code}: ${tail(output, 8)}` });
      });
    }),

    recordDeadEnd: (entry, markdown) => writeDeadEnd(brainDirectory(root), markdown, entry.date, join(home, "dead-ends.md")),

    leverRanking: () => {
      const brain = brainDirectory(root);
      if (brain === undefined) return undefined;
      try {
        return section(readFileSync(join(brain, "business/market-review-2026-11-23-provider-levers.md"), "utf8"), "## 3. The size of each prize");
      } catch {
        return undefined;
      }
    },

    sandboxFindings: () => {
      const brain = brainDirectory(root);
      if (brain === undefined) return undefined;
      try { return section(readFileSync(join(brain, "STATE.md"), "utf8"), "## The sandbox"); } catch { return undefined; }
    },

    publish: (experiment: Experiment, body: string) => {
      const directory = join(home, "pull-requests");
      mkdirSync(directory, { recursive: true });
      const bodyPath = join(directory, `${experiment.id}.md`);
      writeFileSync(bodyPath, body);
      const title = `autolab: ${experiment.title}`.slice(0, 110);
      try {
        git(experiment.worktree!, ["push", "--quiet", "-u", remote, experiment.branch!]);
      } catch (error) {
        return { pushed: false, bodyPath, note: `could not push ${experiment.branch}: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}` };
      }
      const url = git(root, ["remote", "get-url", remote]).replace(/\.git$/, "").replace(/^git@github\.com:/, "https://github.com/");
      const compareUrl = `${url}/compare/${baseBranch}...${experiment.branch}?expand=1`;
      try {
        execFileSync("gh", ["auth", "status"], { stdio: "ignore" });
        const created = execFileSync("gh", ["pr", "create", "--base", baseBranch, "--head", experiment.branch!, "--title", title, "--body-file", bodyPath],
          { cwd: experiment.worktree!, encoding: "utf8" }).trim();
        const number = Number(/\/pull\/(\d+)/.exec(created)?.[1]);
        return { pushed: true, prUrl: created, ...(Number.isFinite(number) ? { prNumber: number } : {}), bodyPath, note: `pull request opened: ${created}` };
      } catch {
        return { pushed: true, compareUrl, bodyPath, note: `branch pushed for the Command Center; the GitHub CLI is not signed in, so the pull request is not opened. Its text is in ${bodyPath}; open it at ${compareUrl}` };
      }
    },

    isMerged: (ref) => {
      try {
        git(root, ["fetch", "--quiet", remote, baseBranch]);
        execFileSync("git", ["-C", root, "merge-base", "--is-ancestor", ref, `${remote}/${baseBranch}`], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    },
  };
}
