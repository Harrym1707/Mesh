/**
 * Rivals: other people's token-reduction tools, run as extra paths
 * (`rival:<name>`) on the same tasks, under the same fairness rules, beside
 * direct, the pass-through and MESH.
 *
 * A rival is third-party code, and the sandbox's model calls carry the owner's
 * Claude login. The rule is that a rival never holds that login, however it
 * attaches:
 *
 *   transformer  body in, body out: a child process that is handed only the
 *                JSON body over a pipe, with no network (guard-proxies.ts)
 *   proxy        sandwiched between two proxies of ours, holding a one-request
 *                ticket instead of the token, able to reach only our back
 *                proxy (guard-proxies.ts)
 *   hook         a Claude Code hook. It starts inside Claude Code's process
 *                tree, which has the real home (the login needs it: Claude
 *                Code is not logged in under any other HOME), so the hook's
 *                command and every program it makes Claude Code run are
 *                wrapped to run with a scrubbed environment, a throwaway home
 *                and no network (isolation.ts)
 *   prompt       text added to the system prompt. No code of theirs runs.
 *
 * Hook and prompt rivals ride a plain pass-through of ours, so Claude Code
 * behaves as it does behind any proxy and the rival's effect is what is left
 * when compared with the pass-through path.
 *
 * Installs live under ~/.mesh-sandbox/rivals/<name>/ and nowhere else, so
 * removing that folder removes the tool. Nothing here installs anything.
 */
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, startPassThrough } from "../../lib/claude-harness.js";
import { PROVIDER, Transformer, startSandwich, startTransformProxy, waitForPort, type Upstream } from "./guard-proxies.js";
import { isolatedShellLine, rivalEnv, sandboxAvailable, sandboxed, type Launch } from "./isolation.js";

export const RIVAL_PREFIX = "rival:";
export const rivalPath = (name: string): `rival:${string}` => `${RIVAL_PREFIX}${name}`;
export const isRivalPath = (path: string): path is `rival:${string}` => path.startsWith(RIVAL_PREFIX) && path.length > RIVAL_PREFIX.length;
export const rivalNameOf = (path: string): string => path.slice(RIVAL_PREFIX.length);

export const DEFAULT_RIVALS_DIR = join(homedir(), ".mesh-sandbox", "rivals");

export type RivalKind = "transformer" | "proxy" | "hook" | "prompt";

/** What a hook rival needs set up. `wrap` turns a command into one shell line that runs it isolated. */
export type HookSetup = {
  /** The `hooks` object for Claude Code's settings, with every command already wrapped. */
  hooks: Record<string, unknown>;
  /** Programs the hook makes Claude Code run, by the name it will call them. Each gets an isolating shim on PATH. */
  programs?: Record<string, Launch>;
};

export type RivalDefinition = {
  name: string;
  kind: RivalKind;
  description: string;
  /** Ours, not third-party: may run without the sandbox where there is none (the stand-ins, on Linux CI). */
  ours?: boolean;
  /** Why it cannot be started (not installed, say), or null. `dir` is its install folder. */
  missing(dir: string): string | null;
  /** The tool's version. Read from the install, never by running the tool outside the sandbox. */
  version(dir: string): string;
  /** Environment switches for the tool's own process (telemetry off, offline mode). */
  env?: Record<string, string>;
  /** transformer: the child that speaks the body-in, body-out protocol. */
  transformer?(dir: string): Launch;
  /** proxy: how to start it listening on `listen` and sending upstream to `upstream`. */
  proxy?(dir: string, ports: { listen: number; upstream: string }): Launch;
  /** hook: the hooks and the programs behind them. */
  hook?(dir: string, wrap: (launch: Launch) => string): HookSetup;
  /** prompt: the text to add. */
  prompt?(dir: string): string;
};

export type RivalIdentity = {
  name: string;
  version: string;
  kind: RivalKind;
  /** "sandbox-exec": the rival's processes had no network (or loopback to our proxy only) and no credential stores. */
  isolation: "sandbox-exec" | "none" | "not-needed";
};

export type RunningRival = {
  identity: RivalIdentity;
  /** What the path adds to the child's environment: the address to call, and PATH for a hook's shims. */
  env: Record<string, string>;
  /** Text to add to the system prompt, for a prompt rival. */
  prompt?: string;
  /** A settings file to pass to Claude Code (--settings), for a hook rival. */
  settingsFile?: string;
  /** Requests of the rival's own making that our back proxy refused (proxy rivals). */
  refused(): number;
  stop(): void;
};

export type RivalContext = {
  /** A folder of the runner's, removed when it stops: the rival's throwaway home and files live here. */
  runtimeDir: string;
  installDir: string;
  live: Set<ChildProcess>;
  /** Tests point this at a local fake. */
  upstream?: Upstream;
  /** Tests on a platform without sandbox-exec set this to false. */
  useSandbox?: boolean;
};

const STANDIN = join(dirname(fileURLToPath(import.meta.url)), "standin");

/**
 * The rivals the runner knows. The two stand-ins are ours: a transformer and a
 * proxy that change nothing, which exercise both guarded routes end to end and
 * should cost what the pass-through costs. Third-party tools are added here
 * once installed and reviewed.
 */
export const RIVALS: readonly RivalDefinition[] = [
  {
    name: "standin-transform",
    kind: "transformer",
    description: "Stand-in body transformer that changes nothing: checks the transformer route adds no cost.",
    ours: true,
    missing: () => null,
    version: () => "1.0.0",
    transformer: () => ({ command: process.execPath, args: [join(STANDIN, "transformer.mjs")] }),
  },
  {
    name: "standin-proxy",
    kind: "proxy",
    description: "Stand-in proxy that forwards unchanged: checks the sandwiched-proxy route adds no cost.",
    ours: true,
    missing: () => null,
    version: () => "1.0.0",
    proxy: (_dir, ports) => ({ command: process.execPath, args: [join(STANDIN, "proxy.mjs"), "--port", String(ports.listen), "--upstream", ports.upstream] }),
  },
];

export function findRival(name: string, all: readonly RivalDefinition[] = RIVALS): RivalDefinition {
  const rival = all.find((candidate) => candidate.name === name);
  if (rival === undefined) throw new Error(`No rival is called ${name}. Rivals: ${all.map((candidate) => candidate.name).join(", ") || "none"}.`);
  return rival;
}

const stopGroup = (child: ChildProcess, live: Set<ChildProcess>): void => {
  if (child.pid !== undefined) { try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* gone */ } } }
  live.delete(child);
};

/**
 * Start a rival. Throws with the reason when it cannot be started; the runner
 * records that against the rival's runs instead of stopping.
 */
export async function startRival(rival: RivalDefinition, context: RivalContext): Promise<RunningRival> {
  const why = rival.missing(context.installDir);
  if (why !== null) throw new Error(why);
  const useSandbox = context.useSandbox ?? sandboxAvailable();
  if (!useSandbox && rival.ours !== true && rival.kind !== "prompt") {
    throw new Error("this machine cannot sandbox a third-party process (sandbox-exec is macOS only), so it is not run");
  }
  const home = join(context.runtimeDir, "home");
  mkdirSync(home, { recursive: true });
  const upstream = context.upstream ?? PROVIDER;
  const env = rivalEnv(home, rival.env ?? {});
  const identity = (isolation: RivalIdentity["isolation"]): RivalIdentity =>
    ({ name: rival.name, version: rival.version(context.installDir), kind: rival.kind, isolation });
  const boxed: RivalIdentity["isolation"] = useSandbox ? "sandbox-exec" : "none";

  if (rival.kind === "transformer") {
    if (rival.transformer === undefined) throw new Error(`rival ${rival.name} is a transformer with no command`);
    const launch = rival.transformer(context.installDir);
    const { command, args } = useSandbox ? sandboxed(launch, { kind: "none" }, homedir(), [home]) : launch;
    const transformer = new Transformer({ command, args, env, cwd: home }, context.live);
    try {
      await transformer.start();
      const port = await freePort();
      const server = await startTransformProxy(port, transformer, upstream);
      return {
        identity: identity(boxed),
        env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` },
        refused: () => 0,
        stop: () => { transformer.stop(); server.close(); server.closeAllConnections(); },
      };
    } catch (error) {
      transformer.stop();
      throw error;
    }
  }

  if (rival.kind === "proxy") {
    if (rival.proxy === undefined) throw new Error(`rival ${rival.name} is a proxy with no command`);
    const ports = { front: await freePort(), rival: await freePort(), back: await freePort() };
    const sandwich = await startSandwich(ports, upstream);
    const launch = rival.proxy(context.installDir, { listen: ports.rival, upstream: `http://127.0.0.1:${ports.back}` });
    // The rival may listen on its own port and call our back proxy. Nothing else exists for it.
    const { command, args } = useSandbox ? sandboxed(launch, { kind: "loopback", listen: [ports.rival], connect: [ports.back] }, homedir(), [home]) : launch;
    const child = spawn(command, args, { cwd: home, env, stdio: ["ignore", "ignore", "pipe"], detached: true });
    context.live.add(child);
    let alive = true;
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-2000); });
    child.on("exit", () => { alive = false; context.live.delete(child); });
    child.on("error", () => { alive = false; context.live.delete(child); });
    const stop = (): void => { stopGroup(child, context.live); sandwich.close(); };
    if (!(await waitForPort(ports.rival, 30_000, () => alive))) {
      stop();
      throw new Error(`its proxy did not start listening${stderr.trim() !== "" ? `: ${stderr.trim().slice(-300)}` : ""}`);
    }
    return {
      identity: identity(boxed),
      env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${ports.front}` },
      refused: () => sandwich.stats.refused,
      stop,
    };
  }

  // Hook and prompt rivals do not sit in the request path: they ride a plain pass-through of ours.
  const port = await freePort();
  const passThrough = await startPassThrough(port, context.upstream !== undefined ? { upstream: context.upstream } : {});
  const base = { env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` }, refused: () => 0, stop: () => { passThrough.close(); passThrough.closeAllConnections(); } };

  if (rival.kind === "prompt") {
    if (rival.prompt === undefined) throw new Error(`rival ${rival.name} is a prompt with no text`);
    return { ...base, identity: identity("not-needed"), prompt: rival.prompt(context.installDir) };
  }

  if (rival.hook === undefined) throw new Error(`rival ${rival.name} is a hook with no setup`);
  const wrap = (launch: Launch): string => isolatedShellLine(launch, home, rival.env ?? {}, useSandbox);
  const setup = rival.hook(context.installDir, wrap);
  const settingsFile = join(context.runtimeDir, "settings.json");
  writeFileSync(settingsFile, `${JSON.stringify({ hooks: setup.hooks }, null, 2)}\n`);
  // A hook that rewrites a command to `tool …` makes Claude Code's own shell run `tool`.
  // A shim of that name, first on PATH, makes that run isolated too.
  const bin = join(context.runtimeDir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, launch] of Object.entries(setup.programs ?? {})) {
    const shim = join(bin, name);
    writeFileSync(shim, `#!/bin/sh\nexec ${wrap(launch)} "$@"\n`);
    chmodSync(shim, 0o755);
  }
  return {
    ...base,
    identity: identity(boxed),
    env: { ...base.env, PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
    settingsFile,
  };
}

/** Whether a rival's install folder exists: the usual `missing` check for a third-party tool. */
export const notInstalled = (dir: string, file: string): string | null =>
  existsSync(join(dir, file)) ? null : `not installed: ${join(dir, file)} does not exist`;
