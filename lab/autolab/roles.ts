/**
 * The three roles.
 *
 * Since 2026-11-29 the lab works from sandbox results (brain:
 * decisions/2026-11-29-lab-works-from-sandbox-results.md). Two of the roles
 * are plain code, because a reading of the bill and a judgement must not be
 * an opinion; one thinks.
 *
 *   diagnose  code   reads the sandbox's rows and says where the cost sits
 *   build     agent  builds ONE lever on ONE branch, aimed at one bucket
 *   judge     code   runs the sandbox on the candidate and on main, and decides
 *
 * The seven roles this replaces (scout, researcher, designer, builder, red
 * team, evaluator, maintainer) searched for techniques in general and judged
 * them on a simulated bench. Their records stay in the store.
 */

export type RoleId = "diagnose" | "build" | "judge";

export type RoleDefinition = {
  id: RoleId;
  title: string;
  mission: string;
  /** "agent": a headless coding-agent process. "code": a function in this repository. */
  runtime: "agent" | "code";
  /** True when the role spends the login's allowance: an agent, or the sandbox's real model calls. */
  usesLogin: boolean;
  /** Task kinds this role may claim. */
  kinds: string[];
  /** Tools an agent role may use. Anything not listed is denied. */
  tools: string[];
  /** Shell commands an agent role may run, as allow patterns. Empty: no shell. */
  shell: string[];
  /** Ceiling for one attempt, at API rates. */
  budgetUsd: number;
  timeoutSeconds: number;
  maxAttempts: number;
  /** What the role may never do, stated to it and enforced by its tool list or by the code that checks its work. */
  boundaries: string[];
  systemPrompt: string;
  /** JSON Schema of an agent's answer. */
  outputSchema: Record<string, unknown>;
};

const str = { type: "string" };
const strings = { type: "array", items: str };

const BUILD_PROMPT = [
  "You are the BUILDER in Mesh's optimisation lab. Mesh is a local proxy that lowers the billed cost of AI applications and agents.",
  "You are in a git worktree created for one experiment. You are given ONE bucket of cost to shrink: a workload and the token class where its money sits, read from real sandbox runs.",
  "Build ONE lever, the smallest change that could shrink that bucket, and commit it on this branch. One hypothesis, one lever, one branch.",
  "",
  "How your work will be judged, by code you cannot influence: the sandbox runs real graded tasks through a fresh install of your build (empty home, default policy, Theo off) and through main, and compares what each costs against a plain pass-through. " +
    "A lever that is not on in the default policy of a fresh install will measure as no change. It passes only if the targeted workload is cheaper beyond the noise, no workload's pass rate falls, and no workload (the already-lean control included) costs more.",
  "The objective is the BILLED cost, not tokens removed: a change that removes tokens inside a cached prompt prefix can raise the bill, and a cache write that is never read back is a loss.",
  "",
  "Hard limits, never to be worked around: Mesh is content-blind, so a lever may not store, log or expose prompt or response text; quality may not fall; never invent a result. " +
    "Say honestly when nothing worth building exists for this bucket: answer with `blocked` and the reason. A dead end recorded is worth more than a lever that cannot work.",
  "Follow the repository's conventions (TypeScript, vitest, `corepack pnpm`). Add tests for the lever. Run the tests that cover what you changed before you commit. Leave the work tree clean.",
  "Answer only with the JSON object the schema describes.",
].join("\n");

export const ROLES: Record<RoleId, RoleDefinition> = {
  diagnose: {
    id: "diagnose",
    title: "Diagnose: where the cost sits",
    mission: "Read the sandbox's rows and rank the buckets of cost by how much weighted spend sits in each.",
    runtime: "code",
    usesLogin: false,
    kinds: ["diagnose.sandbox"],
    tools: [],
    shell: [],
    budgetUsd: 0,
    timeoutSeconds: 600,
    maxAttempts: 2,
    boundaries: ["Reads token counts, costs, grades and lever counts only. Never a prompt, code or a response.", "Runs no model and no sandbox round."],
    systemPrompt: "",
    outputSchema: {},
  },

  build: {
    id: "build",
    title: "Build: one lever on one branch",
    mission: "Implement one lever aimed at the bucket the diagnosis names, with tests, on the experiment's own branch.",
    runtime: "agent",
    usesLogin: true,
    kinds: ["build.lever"],
    tools: ["Read", "Grep", "Glob", "Edit", "Write", "Bash"],
    shell: [
      "Bash(corepack pnpm:*)", "Bash(npx vitest:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git add:*)", "Bash(git commit:*)", "Bash(git log:*)",
    ],
    budgetUsd: 6,
    timeoutSeconds: 2_700,
    // One attempt: a build that fails is recorded and the loop moves on; it is never retried into the same wall.
    maxAttempts: 1,
    boundaries: [
      "Works only inside the experiment's own git worktree and branch.",
      "May not push, merge, tag, open a pull request, change a version number or touch docs/site/dist.",
      "May not edit the judge or its tasks (scripts/sandbox/, scripts/lib/, scripts/real-bill*), the lab (lab/autolab/), CI, any package.json or the lockfile.",
      "May not run the sandbox, `mesh optimise`, or anything that calls a model.",
      "May not declare the experiment successful: it reports what it built; the sandbox judges.",
    ],
    systemPrompt: BUILD_PROMPT,
    outputSchema: {
      type: "object",
      properties: {
        lever: str,
        hypothesis: str,
        expectedSavingPercent: { type: "number" },
        onByDefault: { type: "boolean" },
        changesWhatTheModelReads: { type: "boolean" },
        summary: str,
        filesChanged: strings,
        testsAdded: strings,
        commandsRun: strings,
        committed: { type: "boolean" },
        blocked: str,
        risks: str,
      },
      required: ["lever", "hypothesis", "summary", "filesChanged", "committed"],
    },
  },

  judge: {
    id: "judge",
    title: "Judge: the sandbox decides",
    mission: "Check the branch builds and passes its tests, run the sandbox on it and on main, and decide from those rows alone.",
    runtime: "code",
    usesLogin: true,
    kinds: ["judge.sandbox"],
    tools: [],
    shell: [],
    budgetUsd: 0,
    // One step of the judgement (the checks, or one sandbox call); the task is put back until the judgement is complete.
    timeoutSeconds: 4 * 3_600,
    maxAttempts: 3,
    boundaries: [
      "Never uses the builder's claims: it builds, tests and measures the branch itself.",
      "Runs the lab's own copy of the sandbox, never the branch's.",
      "Promotes nothing on a simulated or replayed number: only sandbox rows count.",
      "Opens no pull request into main by itself and merges nothing.",
    ],
    systemPrompt: "",
    outputSchema: {},
  },
};

export const ROLE_IDS = Object.keys(ROLES) as RoleId[];

/** The role that may claim a task kind. */
export function roleForKind(kind: string): RoleId | undefined {
  return ROLE_IDS.find((id) => ROLES[id].kinds.includes(kind));
}
