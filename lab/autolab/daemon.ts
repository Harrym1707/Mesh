/**
 * The lab's processes.
 *
 *   daemon  - the orchestrator loop. Runs under a LaunchAgent with KeepAlive,
 *             so it starts at login, is restarted if it dies, and needs no
 *             coding-agent session open. It holds no state: every tick reads
 *             the store.
 *   worker  - one finite job. Claims one task for the roles it was started
 *             for, runs it, records the outcome, exits.
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { labRoot, realDeps } from "./env.js";
import { tick, workOnce } from "./orchestrator.js";
import type { RoleId } from "./roles.js";
import { autolabHome, logActivity, openStore } from "./store.js";

export const LAUNCH_LABEL = "dev.meshtoken.autolab";
export const plistPath = (): string => join(homedir(), "Library", "LaunchAgents", `${LAUNCH_LABEL}.plist`);
const pidPath = (): string => join(autolabHome(), "daemon.pid");

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** The pid of a running daemon, if one is. */
export function daemonPid(): number | undefined {
  try {
    const pid = Number(readFileSync(pidPath(), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Start one worker process for `roles`. Its output goes to the lab's worker log. */
export function spawnWorker(roles: RoleId[]): boolean {
  try {
    const home = autolabHome();
    mkdirSync(join(home, "logs"), { recursive: true, mode: 0o700 });
    const log = openSync(join(home, "logs", "workers.log"), "a", 0o600);
    const child = spawn(process.execPath, ["--import", "tsx", join(labRoot(), "lab/autolab/cli.ts"), "work", "--roles", roles.join(",")], {
      cwd: labRoot(), stdio: ["ignore", log, log], env: process.env,
    });
    closeSync(log);
    child.on("error", () => { /* the task stays queued and the next tick tries again */ });
    return child.pid !== undefined;
  } catch {
    return false;
  }
}

/** The orchestrator loop. Returns only when told to stop. */
export async function runDaemon(options: { intervalMs?: number; once?: boolean } = {}): Promise<void> {
  const home = autolabHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const running = daemonPid();
  if (running !== undefined && running !== process.pid) {
    console.log(`The autolab daemon is already running (pid ${running}).`);
    return;
  }
  writeFileSync(pidPath(), String(process.pid), { mode: 0o600 });
  const db = openStore();
  const deps = realDeps();
  logActivity(db, { actor: "orchestrator", kind: "orchestrator.started", message: `Orchestrator started (pid ${process.pid}) from ${labRoot()}` });

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logActivity(db, { actor: "orchestrator", kind: "orchestrator.stopped", message: `Orchestrator stopping on ${signal}; running workers finish on their own.` });
    try { rmSync(pidPath()); } catch { /* already gone */ }
    process.exit(0);
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  const intervalMs = options.intervalMs ?? 15_000;
  for (;;) {
    try {
      const result = tick(db, deps, spawnWorker);
      if (result.started > 0 || result.reaped > 0) {
        console.log(`[${new Date().toISOString()}] tick: started ${result.started}, reaped ${result.reaped}${result.heldBack ? `, held: ${result.heldBack}` : ""}`);
      }
    } catch (error) {
      // A bad tick (a locked file, a git hiccup) must not end the loop.
      console.error(`[${new Date().toISOString()}] tick failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (options.once) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** One worker: claim one task for these roles, run it, exit. */
export async function runWorker(roles: RoleId[]): Promise<void> {
  const db = openStore();
  const workerId = `worker-${process.pid}`;
  const task = await workOnce(db, workerId, roles, realDeps());
  console.log(`[${new Date().toISOString()}] ${workerId}: ${task === undefined ? "nothing to claim" : `${task.kind} ${task.id} finished`}`);
  db.close();
}

/** Write the LaunchAgent and load it: the lab then runs with no session open, and after a reboot. */
export function installLaunchAgent(): string {
  if (process.platform !== "darwin") throw new Error("The LaunchAgent is macOS only. Elsewhere run `autolab daemon` under your own supervisor.");
  const home = autolabHome();
  mkdirSync(join(home, "logs"), { recursive: true, mode: 0o700 });
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  const xml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LAUNCH_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(process.execPath)}</string><string>--import</string><string>tsx</string>
    <string>${xml(join(labRoot(), "lab/autolab/cli.ts"))}</string><string>daemon</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(labRoot())}</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${xml(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")}</string>
    <key>MESH_AUTOLAB_HOME</key><string>${xml(home)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(join(home, "logs", "daemon.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(home, "logs", "daemon.log"))}</string>
</dict></plist>
`;
  writeFileSync(plistPath(), plist, { mode: 0o644 });
  return plistPath();
}

export const launchAgentInstalled = (): boolean => existsSync(plistPath());
