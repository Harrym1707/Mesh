/**
 * `pnpm autolab <command>` - operate the autonomous lab.
 *
 *   status              what the store says: orchestrator, queue, spend, knowledge
 *   daemon [--once]     the orchestrator loop (normally run by the LaunchAgent)
 *   work --roles a,b    one worker: claim one task, run it, exit
 *   install | uninstall the LaunchAgent that keeps the daemon running
 *   dashboard [--port]  the local dashboard
 *   pause | resume      stop / allow starting new work
 *   config key=value    change a limit (dailyBudgetUsd, dailyAgentRuns, maxWorkers, ...)
 *   scout "<focus>"     queue a scouting task on a focus area of your choosing
 *   bench [--root dir]  run the fixed benchmark against a checkout
 *   log [n]             the last n lines of the activity log
 */

import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { runBenchmarkAgainst } from "./bench.js";
import { daemonPid, installLaunchAgent, LAUNCH_LABEL, launchAgentInstalled, plistPath, runDaemon, runWorker } from "./daemon.js";
import { dashboardData, serveDashboard } from "./dashboard.js";
import { labRoot } from "./env.js";
import { DEFAULT_CONFIG, loadConfig, orchestratorState, saveConfig, type OrchestratorConfig } from "./orchestrator.js";
import { enqueue } from "./queue.js";
import { ROLES, ROLE_IDS, type RoleId } from "./roles.js";
import { autolabHome, logActivity, openStore } from "./store.js";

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
      console.log(`Autonomous lab — store ${autolabHome()}/autolab.db, code ${labRoot()}`);
      console.log(`Orchestrator: ${pid !== undefined ? `process ${pid} is running` : "no daemon process"}; last tick ${state.lastTick ?? "never"}${state.alive ? "" : " (stale)"}; LaunchAgent ${launchAgentInstalled() ? "installed" : "not installed"}${state.config.paused ? "; PAUSED" : ""}`);
      console.log(`Queue: ${state.queue.queued} queued, ${state.queue.running} running, ${state.queue.succeeded} succeeded, ${state.queue.dead} dead, ${state.queue.cancelled} cancelled`);
      console.log(`Spend today: $${state.spend.usd.toFixed(2)} of $${state.config.dailyBudgetUsd.toFixed(2)} in ${state.spend.runs} runs${state.heldBack ? ` — held: ${state.heldBack}` : ""}`);
      console.log(`Findings: ${JSON.stringify(data.research.byStatus)}  Hypotheses: ${JSON.stringify(data.hypotheses.byStatus)}`);
      console.log(`Experiments: ${JSON.stringify(data.experiments.byStatus)}  Implementations: ${JSON.stringify(data.engineering.byStatus)}`);
      console.log(`Validated optimisations: ${data.performance.validatedThisWeek} this week, ${data.performance.validatedTotal} in total; ${data.performance.awaitingApproval} awaiting approval`);
      for (const worker of data.workforce) console.log(`  ${String(worker.role).padEnd(11)} ${String(worker.state).padEnd(7)} ${worker.succeeded}/${worker.runs} runs  $${Number(worker.spentUsd).toFixed(2)}  ${worker.assignment ?? ""}`);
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
      console.log(`Autonomous lab dashboard: ${url}  (Ctrl+C to stop)`);
      await new Promise(() => { /* serve until interrupted */ });
      break;
    }
    case "pause":
    case "resume": {
      saveConfig(openStore(), { paused: command === "pause" });
      console.log(command === "pause" ? "Paused: no new work is started; running tasks finish." : "Resumed.");
      break;
    }
    case "config": {
      const db = openStore();
      const update: Record<string, unknown> = {};
      for (const pair of rest) {
        const [key, value] = pair.split("=");
        if (key === undefined || value === undefined || !(key in DEFAULT_CONFIG)) throw new Error(`Unknown setting "${pair}". Settings: ${Object.keys(DEFAULT_CONFIG).join(", ")}`);
        update[key] = value === "true" ? true : value === "false" ? false : Number(value);
        if (typeof update[key] === "number" && !Number.isFinite(update[key] as number)) throw new Error(`"${pair}" is not a number.`);
      }
      const config = Object.keys(update).length > 0 ? saveConfig(db, update as Partial<OrchestratorConfig>) : loadConfig(db);
      console.log(JSON.stringify(config, null, 2));
      break;
    }
    case "scout": {
      const focus = rest.join(" ").trim();
      if (focus === "") throw new Error('Give a focus area: autolab scout "prompt cache hit rate for RAG"');
      const { task, created } = enqueue(openStore(), {
        kind: "scout.discover", role: "scout", title: `Scout: ${focus.slice(0, 90)}`, payload: { focus }, priority: 80, dedupeKey: `scout:${focus.slice(0, 80)}`,
        budgetUsd: ROLES.scout.budgetUsd, timeoutSeconds: ROLES.scout.timeoutSeconds, maxAttempts: ROLES.scout.maxAttempts, actor: "human",
      });
      console.log(created ? `Queued ${task.id}.` : `Already queued as ${task.id}.`);
      break;
    }
    case "bench": {
      const result = await runBenchmarkAgainst(flag("--root") ?? labRoot());
      console.log(`Benchmark ${result.version} [${result.basis}] against ${result.gitRef}`);
      for (const entry of result.workloads) {
        console.log(`  ${entry.workload.padEnd(22)} cost/task ${String(Math.round(entry.costUnits / entry.tasks)).padStart(8)}  calls/task ${(entry.apiCalls / entry.tasks).toFixed(1).padStart(5)}  cache reads ${(entry.cacheReadShare * 100).toFixed(0).padStart(3)}%  cache safe ${entry.cacheSafe ? "yes" : "NO"}`);
      }
      break;
    }
    case "log": {
      const rows = openStore().prepare("SELECT at, actor, kind, message FROM activity ORDER BY id DESC LIMIT ?").all(Number(rest[0] ?? 40)).reverse();
      for (const row of rows) console.log(`${String(row.at).slice(0, 19).replace("T", " ")}  ${String(row.actor).padEnd(12)} ${String(row.kind).padEnd(26)} ${row.message}`);
      break;
    }
    default:
      console.log("Usage: autolab <status|daemon|work|install|uninstall|dashboard|pause|resume|config|scout|bench|log>");
      process.exitCode = command === undefined ? 0 : 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
