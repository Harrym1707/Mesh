/**
 * `pnpm autolab <command>` - operate the lab's loop.
 *
 *   status               what the store says: orchestrator, queue, limits, experiments
 *   diagnose             read the sandbox's rows now and print where the cost sits (no model call)
 *   propose              queue a lever of your choosing: --workload "<name>" "<the lever>" [--expect N]
 *   daemon [--once]      the orchestrator loop (normally run by the LaunchAgent)
 *   work --roles a,b     one worker: claim one task, run it, exit
 *   install | uninstall  the LaunchAgent that keeps the daemon running
 *   dashboard [--port]   the local dashboard
 *   pause | resume       stop / allow starting new work
 *   release-hold         lift a usage-limit hold early (only when you know the limit has lifted)
 *   config key=value     change a limit (dailyAgentRuns, sandboxRunsPerHour, sandboxFromHour, ...)
 *   log [n]              the last n lines of the activity log
 */

import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { daemonPid, installLaunchAgent, LAUNCH_LABEL, launchAgentInstalled, plistPath, runDaemon, runWorker } from "./daemon.js";
import { dashboardData, serveDashboard } from "./dashboard.js";
import { labRoot, realDeps } from "./env.js";
import { DEFAULT_CONFIG, loadConfig, orchestratorState, saveConfig, type OrchestratorConfig } from "./orchestrator.js";
import { proposeLever } from "./pipeline.js";
import { ROLES, ROLE_IDS, type RoleId } from "./roles.js";
import { diagnose, renderDiagnosis } from "./sandbox-read.js";
import { autolabHome, logActivity, openStore, setSetting } from "./store.js";

const [command, ...rest] = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : undefined;
};

function launchctl(args: string[]): string {
  try { return execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (error) { return error instanceof Error ? error.message : String(error); }
}

async function main(): Promise<void> {
  switch (command) {
    case "status": {
      const db = openStore();
      const data = dashboardData(db) as Record<string, any>;
      const state = orchestratorState(db);
      const pid = daemonPid();
      console.log(`Lab loop — store ${autolabHome()}/autolab.db, code ${labRoot()}`);
      console.log(`Orchestrator: ${pid !== undefined ? `process ${pid} is running` : "no daemon process"}; last tick ${state.lastTick ?? "never"}${state.alive ? "" : " (stale)"}; LaunchAgent ${launchAgentInstalled() ? "installed" : "not installed"}${state.config.paused ? "; PAUSED" : ""}`);
      if (state.hold !== undefined) console.log(`HOLDING until ${state.hold.until}: ${state.hold.reason}`);
      console.log(`Queue: ${state.queue.queued} queued, ${state.queue.running} running, ${state.queue.succeeded} succeeded, ${state.queue.dead} dead, ${state.queue.cancelled} cancelled`);
      console.log(`Agent spend today: $${state.spend.usd.toFixed(2)} of $${state.config.dailyBudgetUsd.toFixed(2)}${state.heldBack ? ` — held: ${state.heldBack}` : ""}`);
      console.log(`Sandbox runs by the lab: ${state.sandbox.usedHour} in the last hour of ${state.config.sandboxRunsPerHour}, ${state.sandbox.usedDay} in the last day of ${state.config.dailySandboxRuns}; rounds may start ${state.config.sandboxFromHour === state.config.sandboxToHour ? "at any time" : `between ${state.config.sandboxFromHour}:00 and ${state.config.sandboxToHour}:00`}`);
      const top = data.diagnosis?.targets?.[0];
      console.log(`Diagnosis: ${data.diagnosis ? `${data.diagnosis.runs} sandbox runs read at ${data.diagnosis.at}${top ? `; heaviest bucket ${top.bucket} on "${top.workload}"` : "; no target"}` : "none yet"}`);
      console.log(`Experiments: ${JSON.stringify(data.experiments.byStatus)}  Pull requests: ${JSON.stringify(data.engineering.byStatus)}${state.idle ? `  Idle: ${state.idle}` : ""}`);
      console.log(`Validated optimisations: ${data.performance.validatedThisWeek} this week, ${data.performance.validatedTotal} in total; ${data.performance.awaitingApproval} awaiting the Command Center`);
      for (const worker of data.workforce) console.log(`  ${String(worker.role).padEnd(9)} ${String(worker.state).padEnd(7)} ${worker.succeeded}/${worker.runs} runs  $${Number(worker.spentUsd).toFixed(2)}  ${worker.assignment ?? ""}`);
      break;
    }
    case "diagnose": {
      // Reads rows only. It runs no model and no sandbox round, and does not touch the store.
      const deps = realDeps();
      const { rows, meshRows, sources } = deps.sandboxRows();
      const tasks = deps.sandboxTasks();
      const byWorkload: Record<string, number> = {};
      for (const task of tasks) byWorkload[task.workload] = (byWorkload[task.workload] ?? 0) + task.weight;
      const diagnosis = diagnose({ rows, meshRows, weights: { byWorkload, total: tasks.reduce((sum, task) => sum + task.weight, 0) }, at: new Date().toISOString() });
      console.log(rest.includes("--json") ? JSON.stringify(diagnosis, null, 2) : `${renderDiagnosis(diagnosis)}\n\nRead from: ${sources.join(", ") || "no runs file found"}`);
      break;
    }
    case "propose": {
      const workload = flag("--workload");
      const expect = flag("--expect");
      const skip = new Set([workload, expect, "--workload", "--expect"]);
      const lever = rest.filter((word) => !skip.has(word)).join(" ").trim();
      const known = [...new Set(realDeps().sandboxTasks().filter((task) => task.weight > 0).map((task) => task.workload))];
      if (workload === undefined || lever === "" || !known.includes(workload)) {
        throw new Error(`Usage: autolab propose --workload "<workload>" "<the lever to build>" [--expect <percent>]\nWorkloads the sandbox can judge: ${known.join(", ")}`);
      }
      const hypothesis = proposeLever(openStore(), { workload, lever, ...(expect !== undefined && Number(expect) > 0 ? { expectedSavingPercent: Number(expect) } : {}) });
      console.log(`Queued as ${hypothesis.id}. It is built and judged when no other experiment is open and the loop is not paused.`);
      break;
    }
    case "daemon":
      await runDaemon({ once: rest.includes("--once"), ...(flag("--interval") ? { intervalMs: Number(flag("--interval")) } : {}) });
      break;
    case "work": {
      const roles = (flag("--roles") ?? ROLE_IDS.join(",")).split(",").filter((role): role is RoleId => role in ROLES);
      await runWorker(roles);
      break;
    }
    case "install": {
      const path = installLaunchAgent();
      launchctl(["unload", path]);
      const loaded = launchctl(["load", "-w", path]);
      // `load` registers the job; on some systems it does not start it until asked.
      launchctl(["kickstart", `gui/${process.getuid?.() ?? 501}/${LAUNCH_LABEL}`]);
      const db = openStore();
      logActivity(db, { actor: "human", kind: "launchagent.installed", message: `LaunchAgent ${LAUNCH_LABEL} installed and loaded from ${labRoot()}` });
      console.log(`Installed ${path}${loaded.trim() ? `\n${loaded.trim()}` : ""}\nThe orchestrator now starts at login and is restarted if it stops. Logs: ${autolabHome()}/logs/daemon.log`);
      break;
    }
    case "uninstall": {
      if (existsSync(plistPath())) {
        launchctl(["unload", "-w", plistPath()]);
        rmSync(plistPath());
        logActivity(openStore(), { actor: "human", kind: "launchagent.removed", message: `LaunchAgent ${LAUNCH_LABEL} unloaded and removed` });
        console.log(`Removed ${plistPath()}. The store in ${autolabHome()} is untouched.`);
      } else console.log("No LaunchAgent is installed.");
      break;
    }
    case "dashboard": {
      const { url } = await serveDashboard(openStore(), Number(flag("--port") ?? 8797));
      console.log(`Lab dashboard: ${url}  (Ctrl+C to stop)`);
      await new Promise(() => { /* serve until interrupted */ });
      break;
    }
    case "pause":
    case "resume": {
      saveConfig(openStore(), { paused: command === "pause" });
      console.log(command === "pause" ? "Paused: no new work is started; running tasks finish." : "Resumed.");
      break;
    }
    case "release-hold": {
      const db = openStore();
      setSetting(db, "hold", "null");
      logActivity(db, { actor: "human", kind: "hold.released", message: "The usage-limit hold was lifted by hand." });
      console.log("Hold lifted.");
      break;
    }
    case "config": {
      const db = openStore();
      const update: Record<string, unknown> = {};
      for (const pair of rest) {
        const [key, value] = pair.split("=");
        if (key === undefined || value === undefined || !(key in DEFAULT_CONFIG)) throw new Error(`Unknown setting "${pair}". Settings: ${Object.keys(DEFAULT_CONFIG).join(", ")}`);
        const kind = typeof DEFAULT_CONFIG[key as keyof OrchestratorConfig];
        update[key] = kind === "string" ? value : kind === "boolean" ? value === "true" : Number(value);
        if (kind === "number" && !Number.isFinite(update[key] as number)) throw new Error(`"${pair}" is not a number.`);
      }
      const config = Object.keys(update).length > 0 ? saveConfig(db, update as Partial<OrchestratorConfig>) : loadConfig(db);
      console.log(JSON.stringify(config, null, 2));
      break;
    }
    case "log": {
      const rows = openStore().prepare("SELECT at, actor, kind, message FROM activity ORDER BY id DESC LIMIT ?").all(Number(rest[0] ?? 40)).reverse();
      for (const row of rows) console.log(`${String(row.at).slice(0, 19).replace("T", " ")}  ${String(row.actor).padEnd(12)} ${String(row.kind).padEnd(26)} ${row.message}`);
      break;
    }
    default:
      console.log("Usage: autolab <status|diagnose|propose|daemon|work|install|uninstall|dashboard|pause|resume|release-hold|config|log>");
      process.exitCode = command === undefined ? 0 : 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
