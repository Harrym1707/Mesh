/**
 * The real outside world for the lab: git worktrees, the build and test
 * commands, the benchmark as a child process, and publishing a branch.
 *
 * Everything long-running is a child process awaited without blocking, so a
 * worker's heartbeat keeps going while a test suite runs.
 */

import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentRunner } from "./agent-runner.js";
import type { Experiment } from "./knowledge.js";
import type { BenchmarkResult, CheckResult, PipelineDeps } from "./pipeline.js";
import { autolabHome } from "./store.js";

/** The checkout this code runs from: the lab's trusted copy of the repository. */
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

export type RealEnvOptions = {
  /** The branch experiments start from and pull requests target. */
  baseBranch?: string;
  remote?: string;
  model?: string;
};

export function realDeps(options: RealEnvOptions = {}): PipelineDeps {
  const root = labRoot();
  const home = autolabHome();
  const remote = options.remote ?? "origin";
  const baseBranch = options.baseBranch ?? "main";
  const worktrees = join(home, "worktrees");
  const baselines = join(home, "baselines");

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
    diff: (worktree, baselineRef) => git(worktree, ["diff", `${baselineRef}..HEAD`]).slice(0, 60_000),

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
      const tests = await run("npx", ["vitest", "run"], worktree, 1_500_000);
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
        if (!ready.ok) throw new Error(`The baseline at ${ref} does not build: ${ready.detail}`);
        writeFileSync(marker, new Date().toISOString());
      }
      return checkout;
    },

    runBenchmark: async (target, config, heartbeat): Promise<BenchmarkResult> => {
      heartbeat();
      // The lab's own copy of the benchmark, pointed at the code in `target`.
      const args = ["--import", "tsx", join(root, "lab/autolab/bench.ts"), "--root", target, ...(config ? ["--config", JSON.stringify(config)] : [])];
      const result = await run(process.execPath, args, root, 900_000);
      heartbeat();
      if (!result.ok) throw new Error(`The benchmark failed against ${target}: ${tail(result.output)}`);
      const line = result.output.split("\n").reverse().find((entry) => entry.startsWith("{"));
      if (line === undefined) throw new Error(`The benchmark printed no result for ${target}.`);
      return JSON.parse(line) as BenchmarkResult;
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
        return { pushed: true, compareUrl, bodyPath, note: `branch pushed; the GitHub CLI is not signed in, so the pull request is not opened. Text is in ${bodyPath}; open it at ${compareUrl}` };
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

    // Content-blind signals from this machine's own Mesh ledger, when there is one:
    // counts and provider-reported token figures only, never a prompt or a response.
    productionSignals: () => {
      const directory = join(homedir(), ".mesh", "ledger");
      if (!existsSync(directory)) return undefined;
      let requests = 0, failed = 0, retries = 0, read = 0, input = 0;
      for (const file of readdirSync(directory).filter((name) => name.endsWith(".jsonl") && !name.endsWith(".features.jsonl"))) {
        const lines = readFileSync(join(directory, file), "utf8").trim().split("\n").slice(-500);
        for (const line of lines) {
          try {
            const event = (JSON.parse(line) as { event?: Record<string, unknown> }).event ?? {};
            requests += 1;
            if (event.status === "failed") failed += 1;
            if (event.duplicateOfRequestId !== undefined) retries += 1;
            read += Number(event.cachedInputTokens ?? 0);
            input += Number(event.inputTokens ?? 0) || Number(event.cachedInputTokens ?? 0) + Number(event.uncachedInputTokens ?? 0) + Number(event.cacheWriteInputTokens ?? 0);
          } catch { /* a malformed line is skipped */ }
        }
      }
      if (requests === 0) return undefined;
      return { requests, failureRate: failed / requests, retryRate: retries / requests, cacheReadShare: input === 0 ? 0 : read / input };
    },
  };
}
