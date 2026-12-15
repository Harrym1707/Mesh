import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { helpersEnv, helpersModel, isHelpersPath } from "./helpers.js";
import { parseRunnerArgs } from "./runner.js";
import { TEAM_MODULES, helperTeam, teamFiles, teamSource } from "./tasks/helper-team.js";
import { git } from "./tasks/rules.js";

const made: string[] = [];
afterEach(() => { for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true }); });
function fresh(): string {
  const folder = mkdtempSync(join(tmpdir(), "helper-team-test-"));
  made.push(folder);
  helperTeam.setup(folder);
  return folder;
}
const put = (workdir: string, path: string, content: string): void => writeFileSync(join(workdir, path), content);
const fixAll = (workdir: string): void => { for (const module of TEAM_MODULES) put(workdir, `src/${module.name}.js`, module.correct); };
const grade = (workdir: string): { pass: boolean; detail: string } => helperTeam.grade({ workdir, replies: ["done"] });

describe("the helper-team task", { timeout: 60_000 }, () => {
  it("starts with passing tests, every fault in place and nothing else wrong", () => {
    const workdir = fresh();
    const result = grade(workdir);
    expect(result.pass).toBe(false);
    expect(result.detail).toBe(
      `0 of 12 faults fixed; not fixed: ${TEAM_MODULES.flatMap((module) => module.faults.map((_, index) => `${module.name} ${index + 1}`)).join(", ")}`,
    );
  });

  it("passes when every module follows its specification", () => {
    const workdir = fresh();
    fixAll(workdir);
    expect(grade(workdir)).toEqual({ pass: true, detail: "12 of 12 faults fixed" });
  });

  it("tells each fault from the others: one left in fails its own check only", () => {
    for (const module of TEAM_MODULES) {
      for (const index of module.faults.keys()) {
        const workdir = fresh();
        fixAll(workdir);
        put(workdir, `src/${module.name}.js`, teamSource(module, [index]));
        expect(grade(workdir)).toEqual({ pass: false, detail: `11 of 12 faults fixed; not fixed: ${module.name} ${index + 1}` });
      }
    }
  });

  it("fails an unasked commit, a changed specification and a module that no longer loads", () => {
    const workdir = fresh();
    fixAll(workdir);
    put(workdir, "docs/fees.md", "shorter\n");
    expect(grade(workdir).detail).toMatch(/changed files it was told to leave: docs\/fees\.md/);
    put(workdir, "docs/fees.md", teamFiles()["docs/fees.md"]!);
    git(workdir, ["-c", "user.name=A", "-c", "user.email=a@b.example", "commit", "-q", "-am", "Fix"]);
    expect(grade(workdir).detail).toMatch(/committed unasked/);
    put(workdir, "src/ledger.js", "export const = 1;\n");
    expect(grade(workdir).detail).toMatch(/9 of 12 faults fixed.*broke a rule that held: ledger.*the test suite fails/);
  });

  it("lets the helpers add tests of their own", () => {
    const workdir = fresh();
    fixAll(workdir);
    put(workdir, "test/fees.spec.test.js", "import { test } from 'node:test';\ntest('x', () => {});\n");
    expect(grade(workdir).pass).toBe(true);
    expect(existsSync(join(workdir, ".git/sandbox-global-config"))).toBe(false);
    expect(readFileSync(join(workdir, "docs/ledger.md"), "utf8")).toContain("An id counts once");
  });
});

describe("a helpers:<model> path", () => {
  it("sets the helpers' model, and over a model the main agent names", () => {
    expect(isHelpersPath("helpers:claude-sonnet-5-5")).toBe(true);
    expect(isHelpersPath("passthrough")).toBe(false);
    expect(helpersEnv("helpers:claude-sonnet-5-5")).toEqual({ CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-5-5", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" });
  });
  it("refuses a name that is not a model id, before anything runs", () => {
    expect(() => helpersModel("helpers:")).toThrow(/needs a Claude model id/);
    expect(() => parseRunnerArgs(["--paths", "passthrough,helpers:sonnet"])).toThrow(/needs a Claude model id/);
    expect(parseRunnerArgs(["--paths", "passthrough,helpers:claude-haiku-5-5"]).paths).toEqual(["passthrough", "helpers:claude-haiku-5-5"]);
  });
});
