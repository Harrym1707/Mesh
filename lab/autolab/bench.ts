/**
 * The benchmark: run the fixed workloads through the code under test and
 * price what would reach the provider.
 *
 * "The code under test" is the reducer in some checkout of the repository: the
 * baseline's, or an experiment's worktree. It is loaded from that checkout at
 * run time. Everything else - the workloads, the pricing, the cache-safety
 * check - is this file's own copy, from the lab's checkout, which an
 * experiment cannot edit. So a change is always judged by a benchmark it did
 * not write.
 *
 * SIMULATOR: request text priced under the provider's published cache rules
 * with an approximate token counter. No model runs, so task completion and
 * output quality are not measured here; they are guarded by the test suite
 * and by the rule that anything changing what the model reads is held for a
 * quality gate.
 *
 * Run directly it prints one JSON object:
 *   node --import tsx lab/autolab/bench.ts --root <checkout> [--config '<json>']
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { layout, priceStream, type AnyObject, type TimedRequest } from "../cache-stream.js";
import { BENCH_VERSION, benchWorkloads, type BenchSession } from "./bench-workloads.js";
import type { BenchmarkResult, BenchmarkWorkloadResult } from "./pipeline.js";

type Reduce = (request: unknown, config: Record<string, unknown>) => { request: unknown };
type TargetCode = {
  reduceRequest: Reduce;
  newGuard: () => unknown;
  defaultConfig: () => Record<string, unknown>;
};

/** Load the reducer, the volatility guard and the default policy from a checkout. */
export async function loadTarget(root: string): Promise<TargetCode> {
  const file = (relative: string): string => pathToFileURL(join(root, relative)).href;
  const reducePath = join(root, "packages/sdk-js/src/reduce-request.ts");
  if (!existsSync(reducePath)) throw new Error(`${root} is not a Mesh checkout: ${reducePath} is missing.`);
  const reduce = await import(file("packages/sdk-js/src/reduce-request.ts")) as { reduceRequest: Reduce };
  const guard = await import(file("packages/sdk-js/src/cache-volatility-guard.ts")) as { CachePrefixVolatilityGuard: new () => unknown };
  const policy = await import(file("packages/sdk-js/src/theo-policy.ts")) as {
    defaultPolicy: (user: string, at: string) => unknown;
    policyToReductionConfig: (policy: unknown) => Record<string, unknown>;
  };
  return {
    reduceRequest: reduce.reduceRequest,
    newGuard: () => new guard.CachePrefixVolatilityGuard(),
    // What a fresh install applies: the default policy, as that checkout defines it.
    defaultConfig: () => policy.policyToReductionConfig(policy.defaultPolicy("benchmark", "2026-01-01T00:00:00.000Z")),
  };
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return index;
}

/**
 * Cache safety of one session: wherever the raw turn N was wholly a prefix of
 * turn N+1 and something is caching (a breakpoint in the reduced request),
 * the reduced turn N must still be wholly a prefix of the reduced turn N+1.
 */
function sessionCacheSafe(raw: BenchSession, reduced: BenchSession): boolean {
  const rawLayouts = raw.map(({ request }) => layout(request).content);
  const reducedLayouts = reduced.map(({ request }) => layout(request));
  for (let turn = 0; turn + 1 < raw.length; turn += 1) {
    if (raw[turn + 1]!.atSeconds <= raw[turn]!.atSeconds) continue; // sent together: not a continuation
    const rawWhole = commonPrefixLength(rawLayouts[turn]!, rawLayouts[turn + 1]!) === rawLayouts[turn]!.length;
    if (!rawWhole) continue;
    const cached = reducedLayouts[turn]!.breakpoints.length > 0 || reducedLayouts[turn + 1]!.breakpoints.length > 0;
    if (!cached) continue;
    const before = reducedLayouts[turn]!.content;
    if (commonPrefixLength(before, reducedLayouts[turn + 1]!.content) !== before.length) return false;
  }
  return true;
}

/** Run the suite against the code in `root`. `config` overrides the checkout's default policy for every workload. */
export async function runBenchmarkAgainst(root: string, config?: Record<string, unknown>, onProgress: () => void = () => {}): Promise<BenchmarkResult> {
  const target = await loadTarget(root);
  const base = config ?? target.defaultConfig();
  const workloads: BenchmarkWorkloadResult[] = [];
  for (const workload of benchWorkloads()) {
    onProgress();
    // One guard per workload, as one proxy process would hold.
    const guarded = base.cacheTtl === undefined ? base : { ...base, cacheVolatilityGuard: target.newGuard() };
    const ordered = workload.sessions
      .flatMap((session, sessionIndex) => session.map((timed, turn) => ({ timed, sessionIndex, turn })))
      .sort((a, b) => a.timed.atSeconds - b.timed.atSeconds || a.sessionIndex - b.sessionIndex || a.turn - b.turn);
    const reducedSessions: BenchSession[] = workload.sessions.map(() => []);
    let errors = 0;
    for (const { timed, sessionIndex, turn } of ordered) {
      let request: AnyObject;
      try {
        request = target.reduceRequest(timed.request, guarded).request as AnyObject;
        // A reducer may never hand back something that is not a request.
        if (typeof request !== "object" || request === null || !Array.isArray(request.messages)) throw new Error("not a request");
      } catch {
        errors += 1;
        request = timed.request;
      }
      reducedSessions[sessionIndex]![turn] = { ...timed, request };
    }
    const all: TimedRequest[] = reducedSessions.flat();
    const priced = priceStream(all);
    workloads.push({
      workload: workload.id,
      tasks: workload.tasks,
      apiCalls: all.length,
      inputTokens: priced.inputTokens,
      outputTokens: all.reduce((sum, timed) => sum + timed.outputTokens, 0),
      costUnits: priced.units,
      cacheReadShare: priced.inputTokens === 0 ? 0 : priced.readTokens / priced.inputTokens,
      cacheSafe: workload.sessions.every((session, index) => sessionCacheSafe(session, reducedSessions[index]!)),
      errorRate: all.length === 0 ? 0 : errors / all.length,
      retryRate: workload.retryRate,
    });
  }
  let gitRef = "unknown";
  try { gitRef = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(); } catch { /* not a git checkout */ }
  return { version: BENCH_VERSION, basis: "SIMULATOR", gitRef, workloads };
}

// Run as a script: print the result as one JSON object on the last line.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (name: string): string | undefined => {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
  };
  const root = arg("--root") ?? process.cwd();
  const config = arg("--config");
  runBenchmarkAgainst(root, config === undefined ? undefined : JSON.parse(config) as Record<string, unknown>)
    .then((result) => { process.stdout.write(`${JSON.stringify(result)}\n`); })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exit(1);
    });
}
