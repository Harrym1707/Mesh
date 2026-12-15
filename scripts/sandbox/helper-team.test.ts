import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { helpersEnv, helpersModel, isHelpersPath } from "./helpers.js";
import { parseRunnerArgs } from "./runner.js";
import { BUILD_MODULES, buildFiles, buildReference, helperBuild } from "./tasks/helper-build.js";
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

describe("the helper-build task", { timeout: 60_000 }, () => {
  const start = (): string => {
    const folder = mkdtempSync(join(tmpdir(), "helper-build-test-"));
    made.push(folder);
    helperBuild.setup(folder);
    put(folder, "ok.test.js", "import { test } from 'node:test';\ntest('x', () => {});\n");
    return folder;
  };
  const build = (workdir: string): void => { for (const { name } of BUILD_MODULES) put(workdir, `src/${name}.js`, buildReference(name)); };
  const judge = (workdir: string): { pass: boolean; detail: string } => helperBuild.grade({ workdir, replies: ["done"] });

  it("scores the stubs nothing and the references in full", () => {
    const workdir = start();
    expect(judge(workdir)).toMatchObject({ pass: false, detail: expect.stringMatching(/^0 of 24 checks right/) });
    build(workdir);
    expect(judge(workdir)).toEqual({ pass: true, detail: "24 of 24 checks right" });
  });

  it("notices one rule missed in each module, and says which checks found it", () => {
    const slips: Array<[string, string, string, RegExp]> = [
      ["book", "other.owner !== order.owner", "true", /^22 of 24 checks right; book: one owner on both sides \d+\/300, all rules at once/],
      ["sheet", "typeof value === \"number\") all.push(value);", "typeof value !== \"string\" && value !== EMPTY) all.push(Number(value));", /sheet: .*all rules at once/],
      ["cron", "if (!hours.star) runs.add(spring + 60 * MINUTE);", "", /cron: clocks forward \d+\/250/],
      ["billing", "(rest === 50n && vat % 2n === 1n)", "rest === 50n", /billing: .*all rules at once/],
    ];
    for (const [name, right, wrong, found] of slips) {
      const workdir = start();
      build(workdir);
      const source = buildReference(name);
      expect(source).toContain(right);
      put(workdir, `src/${name}.js`, source.replace(right, wrong));
      const result = judge(workdir);
      expect(result.pass).toBe(false);
      expect(result.detail).toMatch(found);
    }
  });

  it("does not give the agent the references or the checks", () => {
    expect(Object.keys(buildFiles()).sort()).toEqual([
      "README.md", "docs/billing.md", "docs/book.md", "docs/cron.md", "docs/sheet.md", "package.json", "src/billing.js", "src/book.js", "src/cron.js", "src/sheet.js",
    ]);
    expect(Object.values(buildFiles()).join("")).not.toContain("Reference for");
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
