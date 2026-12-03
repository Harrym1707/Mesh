/**
 * Theo inside the sandbox: he watches, he chooses, the graders judge.
 *
 * The `mesh+<lever>` paths test a lever a person picked. `mesh+theo` tests what
 * Theo picks for himself. One MESH is started in an empty home; each task is
 * run through it once, unrecorded, so Theo has traffic to watch; then one
 * cycle of Theo runs over what MESH spooled (blind features only: counts and
 * keyed hashes), and what he chose is written into that home's policy. The
 * measured rounds then run on that MESH like on any other path.
 *
 * What is applied, and what is not. In the product a lever Theo wants is held
 * back until his replay gate has proven it, and the gate needs a provider key.
 * The sandbox runs on a login, so here the graders are the proof: his choice
 * is applied unproven, in a throwaway home, on sandbox tasks only. Of his
 * queue, only the levers whose settings he worked out from watching this
 * workload are applied (today that is the tool-description trim, with the list
 * of tools he saw go unused). His other candidates are generic, and applying
 * several at once would leave no way to say which one did what; they are
 * logged, and can be run one at a time as `mesh+<lever>` paths.
 *
 * Nothing here runs `optimise`, touches this machine's own ~/.mesh, or leaves
 * the run's temporary folder.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runTheoOnce } from "../../packages/cli/src/theo.js";
import { defaultPolicy, type TheoLever } from "../../packages/sdk-js/src/theo-policy.js";

export const THEO_PATH = "mesh+theo";

export type TheoChoice = {
  /** Theo's own report of the cycle, as `mesh theo` prints it. */
  report: string;
  /** Every candidate he queued, in his order. */
  queue: Array<{ lever: string; rationale: string; params?: Record<string, unknown> }>;
  /** The candidates the sandbox applies: those with settings he derived from this workload. */
  applied: TheoLever[];
};

/** Run one cycle of Theo over what a sandbox MESH spooled into `ledgerDir`. Changes no policy. */
export async function theoChoose(ledgerDir: string): Promise<TheoChoice> {
  // `test`: he observes and queues candidates to prove. He never publishes at this level.
  const result = await runTheoOnce({ ledgerDir, customer: "sandbox", maxSamples: 20, apply: false, autonomy: "test", quiet: true });
  if (result === undefined) return { report: "Theo saw no traffic to learn from.", queue: [], applied: [] };
  const queue = result.memory.hypotheses.map((hypothesis) => ({
    lever: hypothesis.lever,
    rationale: hypothesis.rationale,
    ...(hypothesis.params !== undefined ? { params: hypothesis.params } : {}),
  }));
  const applied: TheoLever[] = queue
    .filter((candidate) => candidate.params !== undefined)
    // "lossless" so MESH's own gate does not withhold it: here the sandbox's graders are the judge.
    .map((candidate) => ({ lever: candidate.lever, class: "lossless" as const, params: candidate.params! }));
  return { report: result.report, queue, applied };
}

/** The home a sandbox MESH was started in, from its ledger folder (see startMesh). */
export const meshHomeFor = (ledgerDir: string): string => join(dirname(ledgerDir), "mesh-home");

/** Write Theo's choice into his MESH's policy: the default policy plus what he chose. A running MESH picks it up. */
export function applyTheoChoice(ledgerDir: string, choice: TheoChoice, at: string): string {
  const base = defaultPolicy("local", at);
  const policy = { ...base, levers: [...base.levers, ...choice.applied], version: base.version + (choice.applied.length > 0 ? 1 : 0) };
  const path = join(meshHomeFor(ledgerDir), ".mesh", "theo-policy.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`);
  return path;
}
