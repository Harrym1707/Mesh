/**
 * The seven specialists.
 *
 * Each has one permanent job, the tools that job needs and no others, a
 * schema its answer must fit, limits on what one job may cost and how long it
 * may run, and the kinds of task it may claim. Five of them think (they run
 * as a headless coding agent); two of them measure (plain code, no model),
 * because a measurement must not be an opinion.
 */

export type RoleId = "scout" | "researcher" | "designer" | "builder" | "red-team" | "evaluator" | "maintainer";

export type RoleDefinition = {
  id: RoleId;
  title: string;
  mission: string;
  /** "agent": a headless coding-agent process. "code": a function in this repository. */
  runtime: "agent" | "code";
  /** Task kinds this role may claim. */
  kinds: string[];
  /** Tools an agent role may use. Anything not listed is denied. */
  tools: string[];
  /** Shell commands an agent role may run, as allow patterns. Empty: no shell. */
  shell: string[];
  /** Where it runs: the lab's read-only checkout, or the experiment's own worktree. */
  workspace: "repository" | "experiment";
  /** Ceiling for one attempt. */
  budgetUsd: number;
  timeoutSeconds: number;
  maxAttempts: number;
  /** What the role may never do, stated to it and enforced by its tool list. */
  boundaries: string[];
  systemPrompt: string;
  /** JSON Schema of the answer. */
  outputSchema: Record<string, unknown>;
  /** What a good answer looks like; the orchestrator checks the parts it can. */
  successCriteria: string[];
};

const COMMON = [
  "You are one specialist in Mesh's autonomous optimisation lab. Mesh is a local proxy that lowers the cost of AI applications and agents.",
  "The lab's objective is a lower BILLED cost per successful task, not fewer tokens: a change that removes tokens inside a cached prompt prefix can raise the bill.",
  "Hard limits, never to be worked around: no customer prompts, code or responses are ever read (Mesh is content-blind); quality may not fall by more than 2%; nothing is deployed without human approval; never invent a result, a source or a measurement.",
  "Say what you checked and what you did not. Mark every claim as established (you read the primary source or ran it), reported (a secondary source says so) or speculative.",
  "Answer only with the JSON object the schema describes.",
].join("\n");

const str = { type: "string" };
const strings = { type: "array", items: str };
const evidence = {
  type: "array",
  items: {
    type: "object",
    properties: { claim: str, basis: { type: "string", enum: ["established", "reported", "speculative"] }, source: str },
    required: ["claim", "basis"],
  },
};
const sources = {
  type: "array",
  items: { type: "object", properties: { title: str, url: str, read: { type: "boolean" } }, required: ["title"] },
};

export const ROLES: Record<RoleId, RoleDefinition> = {
  scout: {
    id: "scout",
    title: "Scout: opportunity discovery",
    mission: "Continuously discover new ways to lower the cost of successful AI workloads through Mesh.",
    runtime: "agent",
    kinds: ["scout.discover"],
    tools: ["Read", "Grep", "Glob", "WebSearch", "WebFetch"],
    shell: [],
    workspace: "repository",
    budgetUsd: 1.5,
    timeoutSeconds: 900,
    maxAttempts: 2,
    boundaries: ["Read-only. No shell, no edits.", "A report is not an output: every useful discovery is a structured opportunity."],
    systemPrompt: `${COMMON}\n\nYou are the SCOUT. You are given a focus area and what the lab already knows. Look outward (papers, provider documentation and changelogs, open-source repositories) and inward (this repository's reducer in packages/sdk-js/src/reduce-request.ts, the lab log in lab/IMPLEMENTATION-LOG.md, docs/NUMBERS.md) for opportunities Mesh does not already have. Return at most five, the most valuable first. Do not return anything the lab already knows unless you have new evidence that changes its status. If the area yields nothing new, say so in nothingNew and name a different area worth exploring next.`,
    outputSchema: {
      type: "object",
      properties: {
        opportunities: {
          type: "array",
          items: {
            type: "object",
            properties: {
              topic: str, description: str, problem: str, technique: str, relevance: str,
              expectedImpact: { type: "string", enum: ["high", "medium", "low"] },
              evidence, sources,
            },
            required: ["topic", "description", "problem", "technique", "relevance", "expectedImpact", "evidence", "sources"],
          },
        },
        areasExplored: strings,
        nothingNew: str,
        nextAreas: strings,
      },
      required: ["opportunities", "areasExplored"],
    },
    successCriteria: ["Each opportunity names a problem, a technique and at least one source.", "No opportunity duplicates a finding the lab holds."],
  },

  researcher: {
    id: "researcher",
    title: "Researcher: technical investigation",
    mission: "Establish whether a proposed technique is technically credible and applicable to Mesh.",
    runtime: "agent",
    kinds: ["research.investigate"],
    tools: ["Read", "Grep", "Glob", "WebSearch", "WebFetch"],
    shell: [],
    workspace: "repository",
    budgetUsd: 2,
    timeoutSeconds: 1_200,
    maxAttempts: 2,
    boundaries: ["Read-only. No shell, no edits.", "Separate what is established from what is speculation."],
    systemPrompt: `${COMMON}\n\nYou are the RESEARCHER. You are given one finding. Read the primary sources and the relevant Mesh code, and decide whether the technique is credible and applicable. Compare it with what Mesh already does and with competing approaches. Be specific about dependencies, compatibility with Mesh's content-blind rule and its prompt-cache safety rule (a lever must change a conversation's bytes the same way on every turn), and about risks. Recommend experiments that could be run offline on recorded workloads. credible is true only if at least one piece of evidence is established or reported by a source you opened.`,
    outputSchema: {
      type: "object",
      properties: {
        credible: { type: "boolean" },
        summary: str, problem: str, technique: str, evidence, sources,
        implementationNotes: str, expectedBenefits: str, limitations: str,
        recommendedExperiments: strings,
      },
      required: ["credible", "summary", "problem", "technique", "evidence", "sources", "limitations", "recommendedExperiments"],
    },
    successCriteria: ["Every evidence item is labelled established, reported or speculative.", "A credible verdict cites a source that was opened."],
  },

  designer: {
    id: "designer",
    title: "Designer: hypothesis development",
    mission: "Turn research into measurable engineering hypotheses.",
    runtime: "agent",
    kinds: ["design.hypothesise"],
    tools: ["Read", "Grep", "Glob"],
    shell: [],
    workspace: "repository",
    budgetUsd: 1,
    timeoutSeconds: 600,
    maxAttempts: 2,
    boundaries: ["Read-only.", "A hypothesis without a metric, a number and a guardrail is rejected."],
    systemPrompt: `${COMMON}\n\nYou are the DESIGNER. You are given a credible finding and the benchmark's metrics. Write at most three hypotheses, each the smallest experiment that could support or refute the finding. Each names ONE benchmark metric, a numeric threshold for the improvement on a named workload, and guardrails (what must not get worse). "Improve context efficiency" is not a hypothesis; "billedCostPerTask on agent-loop falls by at least 5%, with cache-safety holding and no test failing" is. Say exactly which files would change. Prefer lossless changes; a change to what the model reads must be marked needsQualityGate.`,
    outputSchema: {
      type: "object",
      properties: {
        hypotheses: {
          type: "array",
          items: {
            type: "object",
            properties: {
              statement: str, proposedChange: str, metric: str, workload: str,
              threshold: { type: "number" }, guardrails: strings, expectedBenefits: str, expectedRisks: str,
              benchmarkRequirements: strings, filesToChange: strings,
              complexity: { type: "string", enum: ["small", "medium", "large"] },
              priority: { type: "integer", minimum: 1, maximum: 100 },
              needsQualityGate: { type: "boolean" },
            },
            required: ["statement", "proposedChange", "metric", "workload", "threshold", "guardrails", "complexity", "priority", "needsQualityGate"],
          },
        },
        notWorthTesting: str,
      },
      required: ["hypotheses"],
    },
    successCriteria: ["Every hypothesis names a benchmark metric, a positive threshold and a guardrail."],
  },

  builder: {
    id: "builder",
    title: "Builder: experimental engineering",
    mission: "Implement one approved experiment in isolation, with tests.",
    runtime: "agent",
    kinds: ["build.implement"],
    tools: ["Read", "Grep", "Glob", "Edit", "Write", "Bash"],
    shell: [
      "Bash(corepack pnpm install:*)", "Bash(corepack pnpm build:*)", "Bash(corepack pnpm typecheck:*)", "Bash(corepack pnpm lab\\:cache:*)",
      "Bash(npx vitest run:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git add:*)", "Bash(git commit:*)", "Bash(git log:*)",
    ],
    workspace: "experiment",
    budgetUsd: 6,
    timeoutSeconds: 2_700,
    maxAttempts: 2,
    boundaries: [
      "Works only inside the experiment's own git worktree and branch.",
      "May not push, merge, tag, open a pull request, change a version number or touch docs/site/dist.",
      "May not edit the benchmark (lab/autolab/, lab/cache-stream.ts, lab/cache-compat.ts, lab/agent-tasks/) or CI.",
      "May not declare the experiment successful: it reports what it built; the Evaluator measures.",
    ],
    systemPrompt: `${COMMON}\n\nYou are the BUILDER. You are in a git worktree created for one experiment. Implement the hypothesis you are given as the smallest change that tests it, following the repository's conventions (TypeScript, vitest, corepack pnpm; read CLAUDE.md). Add or update tests. Run the build and the tests you touched. Commit your work on the current branch with a clear message. Do not push. Do not edit the benchmark or its workloads, CI, version numbers or the built site. Report what you changed as a claim; you do not judge whether it worked. If the hypothesis cannot be implemented as stated, say why in blocked and change nothing.`,
    outputSchema: {
      type: "object",
      properties: {
        summary: str, filesChanged: strings, testsAdded: strings, commandsRun: strings,
        committed: { type: "boolean" }, blocked: str, notes: str,
      },
      required: ["summary", "filesChanged", "committed"],
    },
    successCriteria: ["The branch has a new commit.", "No protected path was touched.", "The work tree is clean."],
  },

  "red-team": {
    id: "red-team",
    title: "Red Team: independent challenge",
    mission: "Try to show that an experiment should not be accepted.",
    runtime: "agent",
    kinds: ["redteam.review"],
    tools: ["Read", "Grep", "Glob", "Bash"],
    shell: ["Bash(npx vitest run:*)", "Bash(corepack pnpm typecheck:*)", "Bash(corepack pnpm lab\\:cache:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)"],
    workspace: "experiment",
    budgetUsd: 2.5,
    timeoutSeconds: 1_500,
    maxAttempts: 2,
    boundaries: ["May read and run, never edit.", "Independent of the Builder: it is not shown the Builder's reasoning, only the diff and the Evaluator's measurements."],
    systemPrompt: `${COMMON}\n\nYou are the RED TEAM. You are given a hypothesis, the diff of an experiment and the Evaluator's measurements. Your job is to find the reason this should NOT ship. Look for: workloads where it costs more (extra calls, extra latency, a broken prompt cache, a higher bill despite fewer tokens); quality loss (anything that changes what the model reads); edge cases and unusual inputs; reliability and security problems; a benchmark the change fits too closely; tests that do not test the claim. Run the tests if it helps. Give a verdict of block only for a concrete defect you can point to in the code or the numbers; say pass when you tried and found none, and list what you tried.`,
    outputSchema: {
      type: "object",
      properties: {
        verdict: { type: "string", enum: ["pass", "block"] },
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: { severity: { type: "string", enum: ["blocking", "major", "minor"] }, title: str, detail: str, evidence: str },
            required: ["severity", "title", "detail"],
          },
        },
        attemptsMade: strings,
        hiddenCosts: str,
      },
      required: ["verdict", "findings", "attemptsMade"],
    },
    successCriteria: ["A block names a concrete defect.", "A pass lists what was tried."],
  },

  evaluator: {
    id: "evaluator",
    title: "Evaluator: benchmarking and validation",
    mission: "Measure the experiment against its baseline and decide whether the hypothesis held.",
    runtime: "code",
    kinds: ["evaluate.benchmark", "pr.prepare"],
    tools: [],
    shell: [],
    workspace: "experiment",
    budgetUsd: 0,
    timeoutSeconds: 2_400,
    maxAttempts: 2,
    boundaries: ["Never uses the Builder's claims: it builds, tests and benchmarks the branch itself.", "Runs the lab's own copy of the benchmark, never the branch's."],
    systemPrompt: "",
    outputSchema: {},
    successCriteria: ["Baseline and experiment are measured by the same benchmark version.", "The verdict follows from the hypothesis's own metric, threshold and guardrails."],
  },

  maintainer: {
    id: "maintainer",
    title: "Maintainer: production intelligence",
    mission: "Watch what is deployed and what the benchmarks say over time, and turn what it sees into new work.",
    runtime: "code",
    kinds: ["maintain.monitor"],
    tools: [],
    shell: [],
    workspace: "repository",
    budgetUsd: 0,
    timeoutSeconds: 900,
    maxAttempts: 2,
    boundaries: ["Reads metrics, counts and the content-blind ledger only. Never a prompt, code or a response."],
    systemPrompt: "",
    outputSchema: {},
    successCriteria: ["Every regression it reports names the metric, the workload and the two measurements."],
  },
};

export const ROLE_IDS = Object.keys(ROLES) as RoleId[];

/** The role that may claim a task kind. */
export function roleForKind(kind: string): RoleId | undefined {
  return ROLE_IDS.find((id) => ROLES[id].kinds.includes(kind));
}
