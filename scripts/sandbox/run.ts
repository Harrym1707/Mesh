/**
 * `corepack pnpm sandbox` — run the sandbox loop. See README.md in this folder.
 */
import { Cleanup, RUN_USAGE, parseRunnerArgs, planLines, runSandbox } from "./runner.js";
import { reportText } from "./report.js";
import { TASKS } from "./tasks/index.js";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) { console.log(RUN_USAGE); return; }
  const options = parseRunnerArgs(argv);
  const say = (line: string): void => { console.error(line); };

  say("MESH sandbox");
  for (const line of planLines(options, TASKS)) say(`  ${line}`);
  if (options.dryRun) { say("  --dry-run: nothing was called."); return; }
  say("");

  const cleanup = new Cleanup();
  // Stop MESH and the pass-through, kill only what this process started, and
  // remove the working folders, however the run ends.
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    say(`\n${signal}: stopping. The run in progress is not recorded.`);
    cleanup.run();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("exit", () => cleanup.run());

  let result;
  try {
    result = await runSandbox(options, cleanup);
  } finally {
    cleanup.run();
  }

  say("");
  if (result.message !== "") say(result.message);
  say(`${result.runs} run${result.runs === 1 ? "" : "s"} recorded in ${result.out}/runs.jsonl` +
    ` · settings.json ${result.settingsUntouched ? "untouched" : "CHANGED — investigate"}`);
  say("");
  // The report for the build just tested, over everything recorded for it.
  // 0 finished · 2 stopped at the usage limit · 1 anything else
  const code = result.stopped === "finished" || result.stopped === "requested" ? 0 : result.stopped === "limit" ? 2 : 1;
  process.stdout.write(reportText(options.out, { meshBuildExact: result.mesh.build }, options.json), () => process.exit(code));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
