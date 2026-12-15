/**
 * Runs one thinking job: a headless coding-agent process that does one thing
 * and exits.
 *
 * The agent gets the role's instructions, the task's prompt on standard input,
 * a JSON schema its answer must fit, exactly the tools the role lists, a
 * dollar ceiling for the job and a wall-clock limit. It is run in "dontAsk"
 * mode: anything not on the role's allow-list is denied without a prompt.
 * Permission checks are never bypassed. A job that outlives its limit is
 * killed and reported as a timeout, so a hung agent cannot hold the lab up.
 */

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { detectLimit } from "../../scripts/sandbox/usage.js";
import type { AgentResult } from "./pipeline.js";
import type { Task } from "./queue.js";
import type { RoleDefinition } from "./roles.js";

export type AgentRunnerOptions = {
  /** The coding-agent executable. */
  command?: string;
  /** Where each job's full transcript is written. */
  logPath?: (task: Task) => string;
  /** Model override for every role; omitted, the agent's own default is used. */
  model?: string;
};

/** The command line for one job. Exported so tests can assert what an agent is and is not allowed. */
export function agentArguments(role: RoleDefinition, options: { model?: string } = {}): string[] {
  const allowed = [...role.tools.filter((tool) => tool !== "Bash"), ...role.shell];
  return [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(role.outputSchema),
    "--permission-mode", "dontAsk",
    "--no-session-persistence",
    "--max-budget-usd", String(role.budgetUsd),
    "--tools", role.tools.join(","),
    "--allowedTools", ...allowed,
    "--append-system-prompt", `${role.systemPrompt}\n\nYour boundaries:\n${role.boundaries.map((line) => `- ${line}`).join("\n")}`,
    ...(options.model ? ["--model", options.model] : []),
  ];
}

/**
 * The login's usage-limit message, if that is why the agent did no work. The
 * CLI has returned it two ways: as an error result (HTTP 429), and as an
 * ordinary "success" whose only text is "You've hit your session limit ·
 * resets 1am (Europe/London)" with no structured answer. Both are a stop for
 * the whole lab, never a reason to try again.
 */
export function usageLimitOf(answer: { is_error?: boolean; result?: string; structured_output?: unknown; api_error_status?: number } | undefined): string | undefined {
  if (answer === undefined) return undefined;
  const asError = detectLimit(answer as Record<string, unknown>);
  if (asError !== null) return asError;
  const text = typeof answer.result === "string" ? answer.result : "";
  if (answer.structured_output === undefined && text.length < 400 && /\b(hit|reached)\s+your\b.{0,40}\blimit\b/i.test(text)) return text;
  return undefined;
}

type AgentJson = {
  is_error?: boolean;
  subtype?: string;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  permission_denials?: unknown[];
  api_error_status?: number;
};

function parseAnswer(stdout: string): AgentJson | undefined {
  const text = stdout.trim();
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as AgentJson;
  } catch {
    // Some versions print log lines before the result; the result is the last JSON object.
    const start = text.lastIndexOf('\n{"type":"result"');
    if (start >= 0) {
      try { return JSON.parse(text.slice(start + 1)) as AgentJson; } catch { /* fall through */ }
    }
    return undefined;
  }
}

export function createAgentRunner(options: AgentRunnerOptions = {}): (
  role: RoleDefinition,
  prompt: string,
  context: { cwd: string; task: Task; heartbeat: () => void },
) => Promise<AgentResult> {
  const command = options.command ?? "claude";
  return (role, prompt, context) => new Promise<AgentResult>((resolve) => {
    const logPath = options.logPath?.(context.task);
    const args = agentArguments(role, options.model ? { model: options.model } : {});
    let child;
    try {
      child = spawn(command, args, { cwd: context.cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env });
    } catch (error) {
      resolve({ ok: false, error: `could not start the agent: ${error instanceof Error ? error.message : String(error)}`, retryable: true, usage: {} });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const beat = setInterval(() => context.heartbeat(), 15_000);
    const limit = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref?.();
    }, role.timeoutSeconds * 1000);

    const finish = (result: AgentResult): void => {
      if (settled) return;
      settled = true;
      clearInterval(beat);
      clearTimeout(limit);
      if (logPath !== undefined) {
        try {
          mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
          writeFileSync(logPath, `# ${role.id} · ${context.task.kind} · ${context.task.id}\n\n## Prompt\n${prompt}\n\n## Output\n${stdout}\n\n## Errors\n${stderr}\n`, { mode: 0o600 });
        } catch { /* a log that cannot be written never fails the job */ }
      }
      resolve(result);
    };

    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => finish({ ok: false, error: `the agent process failed: ${error.message}`, retryable: true, usage: {} }));
    child.on("close", (code) => {
      const answer = parseAnswer(stdout);
      const usage = {
        costUsd: answer?.total_cost_usd ?? 0,
        tokensIn: (answer?.usage?.input_tokens ?? 0) + (answer?.usage?.cache_read_input_tokens ?? 0) + (answer?.usage?.cache_creation_input_tokens ?? 0),
        tokensOut: answer?.usage?.output_tokens ?? 0,
        ...(logPath ? { logPath } : {}),
      };
      if (timedOut) {
        finish({ ok: false, error: `the agent ran past its ${role.timeoutSeconds}s limit and was stopped`, retryable: true, usage });
        return;
      }
      if (answer === undefined) {
        finish({ ok: false, error: `the agent exited with code ${code} and no readable answer: ${stderr.slice(-400) || stdout.slice(-400)}`, retryable: true, usage });
        return;
      }
      const limit = usageLimitOf(answer);
      if (limit !== undefined) {
        finish({ ok: false, error: `the login is at its usage limit: ${limit.slice(0, 300)}`, retryable: true, usage, limit });
        return;
      }
      if (answer.is_error === true || answer.subtype !== "success") {
        // Out of budget or out of turns will not improve on a retry with the same limits.
        const retryable = !/budget|max_turns/i.test(answer.subtype ?? "");
        finish({ ok: false, error: `the agent ended with ${answer.subtype ?? "an error"}: ${(answer.result ?? "").slice(0, 400)}`, retryable, usage });
        return;
      }
      let output = answer.structured_output;
      if (output === undefined && typeof answer.result === "string") {
        try { output = JSON.parse(answer.result.replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { output = undefined; }
      }
      if (typeof output !== "object" || output === null || Array.isArray(output)) {
        finish({ ok: false, error: "the agent's answer was not the JSON object its schema asks for", retryable: true, usage });
        return;
      }
      finish({ ok: true, output: output as Record<string, unknown>, usage });
    });
    child.stdin.on("error", () => { /* the process may exit before reading; the close handler reports it */ });
    child.stdin.end(prompt);
  });
}
