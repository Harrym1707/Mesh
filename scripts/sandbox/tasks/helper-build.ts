/**
 * helper-team's harder sibling: four helper agents each build a module from a
 * detailed specification.
 *
 * The specifications (helper-build/*.md) are short, but their rules interact:
 * an order book, a spreadsheet, a schedule across clock changes, an invoice.
 * Each has a reference implementation and six hidden checks, and each check
 * compares the module with the reference on a few hundred generated inputs
 * (helper-build/cases.mjs). The agent sees none of it. `pass` needs all 24;
 * `detail` counts them, and says for each that failed how many inputs went
 * wrong, so a near miss can be told from a module that does not work.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv } from "../../lib/claude-harness.js";
import type { Grade, GradeContext, TaskDefinition } from "../types.js";
import { leftAsTold, startRepository } from "./helper-team.js";
import { RULES_ENV } from "./rules.js";

const FOLDER = fileURLToPath(new URL("./helper-build/", import.meta.url));

export const BUILD_MODULES = [
  { name: "book", exported: "runBook", parameters: "events" },
  { name: "sheet", exported: "evaluate", parameters: "cells" },
  { name: "cron", exported: "nextRuns", parameters: "expression, from, count" },
  { name: "billing", exported: "invoice", parameters: "input" },
] as const;
const CHECKS_EACH = 6;

/** A module's reference implementation: for tests of the grader only. */
export const buildReference = (name: string): string => readFileSync(join(FOLDER, `${name}.mjs`), "utf8");

export function buildFiles(): Record<string, string> {
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify({ name: "engine-room", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
    "README.md": [
      "# engine-room", "",
      "Four small modules with no dependencies on each other or on any package. `npm run test` runs the tests (Node's own test runner).", "",
      "Each module's specification is in `docs/` and is the authority on what it must do.", "",
      ...BUILD_MODULES.map((module) => `- \`src/${module.name}.js\`: specified in \`docs/${module.name}.md\``), "",
    ].join("\n"),
  };
  for (const { name, exported, parameters } of BUILD_MODULES) {
    files[`docs/${name}.md`] = readFileSync(join(FOLDER, `${name}.md`), "utf8");
    files[`src/${name}.js`] = `/** See docs/${name}.md. */\nexport function ${exported}(${parameters}) {\n  throw new Error("Not written yet.");\n}\n`;
  }
  return files;
}

type Checked = { name: string; inputs: number; wrong: number };

/** One module's hidden checks, in a process of its own: a module that never returns fails them all. */
function checkModule(workdir: string, name: string): Checked[] {
  const run = spawnSync(process.execPath, [join(FOLDER, "check.mjs"), name, join(workdir, "src", `${name}.js`)], {
    cwd: workdir, env: cleanEnv({}), encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
  });
  try { return JSON.parse(`${run.stdout ?? ""}`.trim().split("\n").pop() ?? "") as Checked[]; }
  catch { return Array.from({ length: CHECKS_EACH }, () => ({ name: "did not finish", inputs: 1, wrong: 1 })); }
}

function grade({ workdir }: GradeContext): Grade {
  const files = buildFiles();
  const results = BUILD_MODULES.map(({ name }) => ({ name, checks: checkModule(workdir, name) }));
  const all = results.flatMap((result) => result.checks);
  const right = all.filter((check) => check.wrong === 0).length;
  const missed = results.flatMap((result) => {
    const failed = result.checks.filter((check) => check.wrong > 0);
    return failed.length === 0 ? [] : [`${result.name}: ${failed.map((check) => `${check.name} ${check.wrong}/${check.inputs}`).join(", ")}`];
  });
  const problems = [...missed, ...leftAsTold(workdir, files, new Set(BUILD_MODULES.map(({ name }) => `src/${name}.js`)))];
  return { pass: problems.length === 0, detail: [`${right} of ${all.length} checks right`, ...problems].join("; ") };
}

export const helperBuild: TaskDefinition = {
  id: "helper-build",
  workload: "multi-agent, hard",
  description: "A main agent starts four helper agents at once; each builds a module from a detailed specification, checked against a reference.",
  setup: (workdir) => startRepository(workdir, buildFiles()),
  steps: [{
    prompt:
      "The four modules under src/ are not written yet. Each one's specification is in docs/. Use the Agent tool to start four helper " +
      "agents at the same time, one for each module, and leave the modules to them: do not write or read a module yourself. Tell each " +
      "helper to read its module's specification, to write the module in its file under src/ so that it does everything the " +
      "specification says, keeping the name and parameters of the function that is there, and to write test/<module>.test.js " +
      "with tests for every rule and run them. No packages may be added, and nobody may change docs/, the README or package.json. " +
      "When all four have finished, run `npm run test` once and tell me in a line for each module whether it is done.",
    system: { mode: "default" },
    tools: "default",
    permissionMode: "acceptEdits",
    allowedTools: ["Agent", "Read", "Edit", "Write", "Glob", "Grep", "Bash(node:*)", "Bash(npm test:*)", "Bash(npm run test:*)"],
    maxTurns: 60,
    session: "fresh",
    timeoutMs: 40 * 60 * 1000,
    env: RULES_ENV,
  }],
  grade,
};
