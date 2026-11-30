#!/usr/bin/env node
/**
 * Ours, not RTK's: the Claude Code hook (PreToolUse on Bash) that asks RTK to
 * rewrite a command, as RTK's own hook does. RTK's installer (`rtk init -g`)
 * writes into ~/.claude, so it is not used; this file is the hook instead.
 *
 *   node rtk-hook.mjs <path to rtk>      the hook event on stdin
 *
 * `rtk rewrite` prints the rewritten command and exits 0 or 3 when there is
 * one (RTK's documented contract); anything else means run the command as it
 * is. Unlike RTK's hook this one never answers the permission question: the
 * rewritten command is checked against the task's allow rules like any other.
 *
 * It runs inside the sandbox, with a scrubbed environment and a throwaway home.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const rtk = process.argv[2];
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  let event;
  try { event = JSON.parse(input); } catch { process.exit(0); }
  const command = event?.tool_input?.command;
  if (event?.tool_name !== "Bash" || typeof command !== "string" || command.trim() === "") process.exit(0);
  const asked = spawnSync(rtk, ["rewrite", command], { encoding: "utf8", timeout: 10_000 });
  const rewritten = (asked.stdout ?? "").trim();
  // What it did with each command, kept by the runner: the throwaway home is the one place a hook's record can go.
  try { appendFileSync(join(process.env.HOME ?? ".", "stats.jsonl"), `${JSON.stringify({ command, exit: asked.status, rewritten: rewritten === "" ? null : rewritten })}\n`); } catch { /* no record */ }
  if ((asked.status !== 0 && asked.status !== 3) || rewritten === "" || rewritten === command.trim()) process.exit(0);
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...event.tool_input, command: rewritten } } })}\n`);
});
