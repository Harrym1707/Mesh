/**
 * Theo inside the sandbox: he watches, he offers, the sandbox says yes as a
 * user would, and he judges his own trial on the traffic that follows.
 *
 * The `mesh+<lever>` paths test a lever a person picked. `mesh+theo` tests the
 * product as a user with no provider key meets it. One MESH is started in an
 * empty home; each task is run through it once or more, unrecorded, so Theo
 * has traffic to watch. Then he runs exactly as `mesh start` runs him: the
 * `recommend` level, no capture to replay, blind features only. With nothing
 * to replay he cannot prove a lossy lever, so he offers a live trial of the one
 * candidate that may be tried that way: the tool-description trim limited to
 * the tools he saw sent and never called.
 *
 * The sandbox then does the one thing a user would do, `mesh theo --accept`,
 * through the same code that command runs. The trim goes into that MESH's
 * policy marked as on trial, and the measured rounds are the trial. After each
 * round Theo runs again and, once the trial has covered its requests, keeps
 * the lever or takes it out on what the ledger shows.
 *
 * So what is measured is Theo's own choice, enforced by the product's own
 * rules, with one yes from the user and no key. His other candidates (which
 * may not run on trial) are logged and left alone.
 *
 * Nothing here runs `optimise`, touches this machine's own ~/.mesh, or leaves
 * the run's temporary folder.
 */
import { dirname, join } from "node:path";
import { runTheoDecision, runTheoOnce, type TheoRunOptions } from "../../packages/cli/src/theo.js";
import type { TheoAction } from "../../packages/sdk-js/src/theo-agent.js";
import { leverOnTrial, type TheoLever } from "../../packages/sdk-js/src/theo-policy.js";

export const THEO_PATH = "mesh+theo";

export type TheoChoice = {
  /** Theo's own report of the cycle, as `mesh theo` prints it. */
  report: string;
  /** Every candidate he queued, in his order. */
  queue: Array<{ lever: string; rationale: string; params?: Record<string, unknown> }>;
  /** What he offered to try on live traffic, in his words. */
  offers: Array<{ lever: string; message: string }>;
  /** The levers now running on trial in his MESH's policy, after the sandbox accepted his offers. */
  applied: TheoLever[];
};

/** What a later cycle of Theo decided about his trials. */
export type TheoVerdict = {
  report: string;
  /** The cycle's trial outcomes and restorations; empty while a trial is still running. */
  outcomes: Array<Extract<TheoAction, { kind: "trial-passed" | "trial-failed" | "tools-restored" | "rolled-back" }>>;
  /** Levers still on trial after this cycle. */
  onTrial: string[];
};

/** The home a sandbox MESH was started in, from its ledger folder (see startMesh). */
export const meshHomeFor = (ledgerDir: string): string => join(dirname(ledgerDir), "mesh-home");

/** The policy file of the MESH whose ledger this is: the one it hot-reloads. */
export const policyPathFor = (ledgerDir: string): string => join(meshHomeFor(ledgerDir), ".mesh", "theo-policy.json");

/** How `mesh start` runs Theo beside the proxy, pointed at a sandbox MESH: recommend, no capture, policy applied. */
const asMeshStartRunsHim = (ledgerDir: string): TheoRunOptions => ({
  ledgerDir, customer: "sandbox", maxSamples: 20, autonomy: "recommend", apply: true, policyPath: policyPathFor(ledgerDir), quiet: true,
});

/** Run the commands' own code without their console output landing in the sandbox's report. */
async function quietly<T>(work: () => T | Promise<T>): Promise<T> {
  const log = console.log;
  console.log = () => {};
  try { return await work(); } finally { console.log = log; }
}

/**
 * One cycle of Theo over what a sandbox MESH spooled, then a yes to every
 * live trial he offers, given the way a user gives it (`mesh theo --accept`).
 */
export async function theoChoose(ledgerDir: string): Promise<TheoChoice> {
  const options = asMeshStartRunsHim(ledgerDir);
  const result = await quietly(() => runTheoOnce(options));
  if (result === undefined) return { report: "Theo saw no traffic to learn from.", queue: [], offers: [], applied: [] };
  const queue = result.memory.hypotheses.map((hypothesis) => ({
    lever: hypothesis.lever,
    rationale: hypothesis.rationale,
    ...(hypothesis.params !== undefined ? { params: hypothesis.params } : {}),
  }));
  const offers = result.memory.proposals.filter((proposal) => proposal.trial !== undefined).map((proposal) => ({ lever: proposal.lever, message: proposal.message }));
  for (const offer of offers) await quietly(() => runTheoDecision({ ...options, accept: offer.lever }));
  // What is on trial now, read back from the cycle a moment later (nothing is judged this soon).
  const after = offers.length > 0 ? await quietly(() => runTheoOnce(options)) : result;
  return { report: result.report, queue, offers, applied: (after ?? result).memory.policy.levers.filter(leverOnTrial) };
}

/** A later cycle of Theo over the same MESH: he judges any trial that has covered its requests. */
export async function theoJudge(ledgerDir: string): Promise<TheoVerdict> {
  const result = await quietly(() => runTheoOnce(asMeshStartRunsHim(ledgerDir)));
  if (result === undefined) return { report: "Theo saw no traffic.", outcomes: [], onTrial: [] };
  const outcomes = result.actions.filter((action): action is TheoVerdict["outcomes"][number] =>
    action.kind === "trial-passed" || action.kind === "trial-failed" || action.kind === "tools-restored" || action.kind === "rolled-back");
  return { report: result.report, outcomes, onTrial: result.memory.policy.levers.filter(leverOnTrial).map((lever) => lever.lever) };
}
