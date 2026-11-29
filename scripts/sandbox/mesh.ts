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
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { REPO, cleanEnv, freePort, stopGroup, waitForHealth } from "../lib/claude-harness.js";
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

export type RunningMesh = { url: string; stop(): void; healthy(): Promise<boolean> };

/**
 * Start MESH on a free port as `real-bill` does: never wired into Claude Code
 * (`--no-install`), never optimising (`--no-theo`), ledger in a folder of ours.
 */
export async function startMesh(target: MeshTarget, ledgerDir: string, live: Set<ChildProcess>): Promise<RunningMesh> {
  const { command, prefix, cwd } = launch(target);
  const port = await freePort();
  // --no-theo is not optional here. See the note at the top of this file.
  const args = [...prefix, "start", "--no-install", "--no-theo", "--port", String(port), "--ledger", ledgerDir];
  const extra: Record<string, string> = {};
  if (policyOf(target) === "default") {
    // An empty home beside the ledger: MESH creates its default policy there.
    const home = join(dirname(ledgerDir), "mesh-home");
    mkdirSync(home, { recursive: true });
    extra.HOME = home;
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
  return { url: `http://127.0.0.1:${port}`, stop, healthy: () => waitForHealth(port, 4) };
}
