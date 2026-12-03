/**
 * The MESH build under test: which one it is, and starting and stopping it.
 *
 * MESH is always started with `--no-theo`, and nothing in the sandbox ever
 * runs MESH's `optimise`. Theo's auto-apply is forbidden on real traffic until
 * its quality graders are validated, and the sandbox's traffic is real.
 *
 * A checkout or a named binary is started with HOME pointing at an empty
 * folder of ours, so MESH writes and uses its default policy: what the report
 * shows is what a fresh install does, whatever this machine's ~/.mesh holds.
 * Only `--installed` runs against the real home, and so against the policy
 * installed there; the report says which.
 *
 * A path named `mesh+<lever>[+<lever>]` is a second MESH, started the same way
 * in an empty home of its own, with those levers added to the default policy.
 * This is how a lever that is off by default is judged: on the same tasks, in
 * the same rounds, beside the plain pass-through and default MESH. The levers
 * are written as class "lossless" so MESH's own gate does not withhold them;
 * that is a statement about this file, not about the lever. Here the sandbox's
 * graders are the judge of whether a lever changed the answers.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { REPO, cleanEnv, freePort, stopGroup, waitForHealth } from "../lib/claude-harness.js";
import { defaultPolicy, knownLeverIds } from "../../packages/sdk-js/src/theo-policy.js";
import type { MeshIdentity } from "./types.js";

export type MeshTarget =
  | { kind: "checkout" }
  | { kind: "installed" }
  | { kind: "bin"; path: string };

type Launch = { command: string; prefix: string[]; cwd: string | undefined; bin: string };

/** The nearest folder at or above `from` that has tsx installed, so `--import tsx` resolves. */
function tsxRoot(from: string): string {
  let folder = from;
  for (;;) {
    if (existsSync(join(folder, "node_modules", "tsx"))) return folder;
    const parent = dirname(folder);
    if (parent === folder) return REPO;
    folder = parent;
  }
}

function launch(target: MeshTarget): Launch {
  if (target.kind === "checkout") {
    // Exactly how real-bill starts this checkout.
    const entry = join(REPO, "packages/cli/src/main.ts");
    return { command: process.execPath, prefix: ["--import", "tsx", entry], cwd: REPO, bin: entry };
  }
  if (target.kind === "installed") {
    const bin = join(homedir(), ".mesh", "bin", "mesh");
    return { command: bin, prefix: [], cwd: undefined, bin };
  }
  const bin = resolve(target.path);
  if (/\.[cm]?ts$/.test(bin)) return { command: process.execPath, prefix: ["--import", "tsx", bin], cwd: tsxRoot(dirname(bin)), bin };
  if (/\.[cm]?js$/.test(bin)) return { command: process.execPath, prefix: [bin], cwd: undefined, bin };
  return { command: bin, prefix: [], cwd: undefined, bin };
}

function git(args: string[]): string | null {
  const run = spawnSync("git", args, { cwd: REPO, encoding: "utf8", timeout: 15_000 });
  return run.status === 0 ? `${run.stdout}`.trim() : null;
}

/**
 * Version and build of the MESH under test. A built binary says so itself
 * (`mesh version --json`). A checkout run from source reports "dev", which
 * could be any commit, so it is named by the last commit that changed the
 * product source under packages/, with "+dirty" when that source has
 * uncommitted changes. A commit that touches only docs, evals or the sandbox
 * itself is therefore the same build, and its runs accumulate together.
 */
export function identifyMesh(target: MeshTarget): MeshIdentity {
  const { command, prefix, cwd, bin } = launch(target);
  if (target.kind === "checkout") {
    let version = "unknown";
    try { version = (JSON.parse(readFileSync(join(REPO, "packages/cli/package.json"), "utf8")) as { version: string }).version; } catch { /* keep unknown */ }
    const commit = git(["log", "-1", "--format=%h", "--", "packages"]);
    const dirty = git(["status", "--porcelain", "--", "packages"]);
    return { version, build: `checkout@${commit !== null && commit !== "" ? commit : "unknown"}${dirty !== null && dirty !== "" ? "+dirty" : ""}`, bin, policy: policyOf(target) };
  }
  const run = spawnSync(command, [...prefix, "version", "--json"], { cwd, env: cleanEnv({}), encoding: "utf8", timeout: 60_000 });
  try {
    const said = JSON.parse(`${run.stdout}`.trim().split("\n").pop() ?? "") as { version?: string; build?: string };
    return { version: said.version ?? "unknown", build: said.build ?? "unknown", bin, policy: policyOf(target) };
  } catch {
    return { version: "unknown", build: "unknown", bin, policy: policyOf(target) };
  }
}

/** Which policy the MESH under test runs with. See the note at the top of this file. */
export function policyOf(target: MeshTarget): "default" | "installed" {
  return target.kind === "installed" ? "installed" : "default";
}

export const VARIANT_PREFIX = "mesh+";
export const isVariantPath = (path: string): path is `mesh+${string}` => path.startsWith(VARIANT_PREFIX) && path.length > VARIANT_PREFIX.length;

/** Levers that do nothing without parameters. */
const NEEDS_PARAMETERS = new Set(["output-cap", "unused-tool-removal"]);

/**
 * One lever as a path names it: its id, and any parameters after `@`. A
 * parameter is a number (`lever@maximumDescriptionTokens=100`) or a list of
 * names joined by `:` (`lever@tools=Agent:Workflow`), since a comma already
 * separates paths. A single name is written with a trailing `:`.
 */
export function leverSpec(written: string): { lever: string; params?: Record<string, number | string[]> } {
  const [lever = "", ...settings] = written.split("@");
  if (settings.length === 0) return { lever };
  const params: Record<string, number | string[]> = {};
  for (const setting of settings) {
    const [name = "", value = ""] = setting.split("=");
    const problem = `${written}: a lever's parameter is written name=number or name=first:second, as in tool-schema-description-trim@maximumDescriptionTokens=100.`;
    if (name === "" || value === "") throw new Error(problem);
    if (value.includes(":")) {
      const names = value.split(":").filter((item) => item !== "");
      if (names.length === 0) throw new Error(problem);
      params[name] = names;
    } else {
      const number = Number(value);
      if (!Number.isFinite(number)) throw new Error(problem);
      params[name] = number;
    }
  }
  return { lever, params };
}

/** The levers a `mesh+…` path names, as written (parameters included), checked against the levers this checkout's MESH knows. */
export function variantLevers(path: string): string[] {
  const levers = [...new Set(path.slice(VARIANT_PREFIX.length).split("+").map((lever) => lever.trim()).filter((lever) => lever !== ""))];
  if (levers.length === 0) throw new Error(`${path} names no lever. Levers: ${knownLeverIds().join(", ")}.`);
  const inDefault = new Set(defaultPolicy("local", "").levers.map((lever) => lever.lever));
  for (const written of levers) {
    const { lever, params } = leverSpec(written);
    if (!knownLeverIds().includes(lever)) throw new Error(`MESH has no lever called ${lever}. Levers: ${knownLeverIds().join(", ")}.`);
    if (NEEDS_PARAMETERS.has(lever) && params === undefined) throw new Error(`The lever ${lever} needs parameters: write them after it as @name=number or @name=first:second.`);
    if (inDefault.has(lever)) throw new Error(`The lever ${lever} is already in the default policy: the mesh path has it.`);
  }
  return levers;
}

/** The policy file a `mesh+…` path starts with: the default policy plus the named levers. */
export function variantPolicy(levers: string[], at: string): ReturnType<typeof defaultPolicy> {
  const policy = defaultPolicy("local", at);
  return { ...policy, levers: [...policy.levers, ...levers.map((written) => ({ ...leverSpec(written), class: "lossless" as const }))] };
}

export type RunningMesh = { url: string; stop(): void; healthy(): Promise<boolean>; ledgerDir?: string };

/**
 * Start MESH on a free port as `real-bill` does: never wired into Claude Code
 * (`--no-install`), never optimising (`--no-theo`), ledger in a folder of ours.
 */
export async function startMesh(target: MeshTarget, ledgerDir: string, live: Set<ChildProcess>, upstream?: string, levers?: string[]): Promise<RunningMesh> {
  if (levers !== undefined && policyOf(target) !== "default") throw new Error("A mesh+… path cannot be used with --installed: it would rewrite this machine's own policy.");
  const { command, prefix, cwd } = launch(target);
  const port = await freePort();
  // --no-theo is not optional here. See the note at the top of this file.
  const args = [...prefix, "start", "--no-install", "--no-theo", "--port", String(port), "--ledger", ledgerDir];
  const extra: Record<string, string> = {};
  // Only with --capture: MESH forwards to a recording pass-through of ours,
  // which forwards to the provider, so what MESH sent on can be seen.
  if (upstream !== undefined) extra.MESH_ANTHROPIC_UPSTREAM = upstream;
  if (policyOf(target) === "default") {
    // An empty home beside the ledger: MESH creates its default policy there.
    const home = join(dirname(ledgerDir), "mesh-home");
    mkdirSync(home, { recursive: true });
    extra.HOME = home;
    if (levers !== undefined) {
      // MESH starts from a policy file it finds; this one is the default plus the levers under test.
      mkdirSync(join(home, ".mesh"), { recursive: true });
      writeFileSync(join(home, ".mesh", "theo-policy.json"), `${JSON.stringify(variantPolicy(levers, new Date().toISOString()), null, 2)}\n`);
    }
  }
  const child = spawn(command, args, { cwd, env: cleanEnv(extra), stdio: "ignore", detached: true });
  live.add(child);
  child.on("exit", () => live.delete(child));
  child.on("error", () => live.delete(child)); // could not be started; the health check below reports it
  const stop = (): void => { stopGroup(child); live.delete(child); };
  if (!(await waitForHealth(port))) {
    stop();
    throw new Error(`MESH did not answer on port ${port}.`);
  }
  return { url: `http://127.0.0.1:${port}`, stop, healthy: () => waitForHealth(port, 4), ledgerDir };
}

/**
 * What MESH's ledger recorded from line `from` on: how many requests, and how
 * many times each lever acted. The ledger is MESH's own account of what it did
 * to a request, so this is how a run knows whether any lever touched it.
 */
export function readLedger(ledgerDir: string, from = 0): { lines: number; requests: number; levers: Record<string, number> } {
  const path = join(ledgerDir, "proxy-anthropic.jsonl");
  if (!existsSync(path)) return { lines: 0, requests: 0, levers: {} };
  const all = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");
  const levers: Record<string, number> = {};
  let requests = 0;
  for (const line of all.slice(from)) {
    try {
      const parsed = JSON.parse(line) as { event?: Record<string, unknown> } & Record<string, unknown>;
      const event = (parsed.event ?? parsed) as { levers?: Array<{ leverId?: string }> };
      requests += 1;
      for (const lever of event.levers ?? []) {
        if (typeof lever.leverId === "string") levers[lever.leverId] = (levers[lever.leverId] ?? 0) + 1;
      }
    } catch { /* a line being written as we read */ }
  }
  return { lines: all.length, requests, levers };
}
