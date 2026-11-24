import type { BlindFeatures } from "./blind-features.js";

/**
 * Rate levers Theo can judge without a model run.
 *
 * A lossy lever changes what the model reads, so it needs a replay proof. A
 * RATE lever does not: the prompt-cache stamp sends the model the same content
 * and only changes what the provider charges for it. Whether it pays is
 * arithmetic on the SHAPE of the traffic - how much of each request is an
 * exact prefix of an earlier one, and how soon it comes back - and that shape
 * is exactly what the content-blind features record (keyed hashes, sizes,
 * timestamps; never a prompt).
 *
 * So this module replays a customer's recorded request shapes through the
 * provider's published cache rules and answers two questions:
 *
 *   1. What would the stamp have done to this traffic's input bill?
 *   2. Is that safely positive, or is this one of the workloads where a stamp
 *      RAISES the bill (a write premium that is never read back)?
 *
 * Pure: no clock, disk, network or provider. It is a prediction from request
 * shapes with approximate token counts, and says so; the realised effect is
 * read afterwards from the provider's own usage figures (`realisedCacheEffect`),
 * which is what a rollback is decided on.
 */

export type TimedFeatures = { timestamp: string; features: BlindFeatures };

export type CacheEconomics = {
  /** An entry is dropped after this long without being read. */
  ttlSeconds: number;
  /**
   * A written entry cannot be read until the request that wrote it has
   * started to answer. Requests sent at the same moment (a fan-out of
   * sub-agents) therefore each pay the write and none reads. Default 3.
   */
  readableAfterSeconds?: number;
  /** Charge for writing, as a multiple of the base input rate. */
  writeMultiplier: number;
  /** Charge for reading, as a multiple of the base input rate. */
  readMultiplier: number;
};

/** Anthropic's published rates: writes 1.25x (5 minutes) or 2x (1 hour), reads 0.1x. */
export const CACHE_5M: CacheEconomics = { ttlSeconds: 300, writeMultiplier: 1.25, readMultiplier: 0.1 };
export const CACHE_1H: CacheEconomics = { ttlSeconds: 3_600, writeMultiplier: 2, readMultiplier: 0.1 };

/**
 * The share of stamped tokens that must be READS for a stamp to break even.
 * A stamped token costs `write` when written and `read` when read, against 1
 * unstamped: `(1 - h) * write + h * read = 1` gives `h = (write - 1) / (write - read)`.
 * 21.7% at the 5-minute rates, 52.6% at the 1-hour rates.
 */
export function breakEvenReadShare(economics: CacheEconomics): number {
  return (economics.writeMultiplier - 1) / (economics.writeMultiplier - economics.readMultiplier);
}

/** The same margin and minimums the reducer applies before it will stamp. */
const APPROX_OVERCOUNT_MARGIN = 1.3;
function stampMinimumTokens(model: string): number {
  return Math.ceil((/haiku/i.test(model) ? 2_048 : 1_024) * APPROX_OVERCOUNT_MARGIN);
}

export type StampSimulation = {
  /** Claude requests the stamp could act on (no caller cache markers). */
  stampableRequests: number;
  /** Claude requests where the caller placed cache markers: the stamp defers. */
  callerCachedRequests: number;
  /** Requests that are not Claude Messages traffic: the stamp never applies. */
  otherRequests: number;
  /** Input cost of ALL requests with no stamp, in base-input-token units. */
  baselineUnits: number;
  /** The same traffic with the stamp on. */
  stampedUnits: number;
  /** (baseline - stamped) / baseline * 100. Negative means the stamp costs money. */
  inputSavingPercent: number;
  /** Tokens written to the cache, and tokens read back from it. */
  writtenTokens: number;
  readTokens: number;
  /** readTokens / (readTokens + writtenTokens): compare with `breakEvenReadShare`. */
  readShare: number;
  /** Requests that paid a write premium on tokens no later request read. */
  writesNeverRead: number;
  /** Requests where a breakpoint was withheld because the prefix was under the cacheable minimum. */
  belowMinimum: number;
  /** Requests where the guard would have withheld a stamp because the prefix churned. */
  guardWithheld: number;
};

type Entry = { chain: string[]; sizes: number[]; lastUsedMs: number; readableAtMs: number; writer: number; readBack: boolean };

/**
 * Replay recorded request shapes with the cache stamp on.
 *
 * Mirrors what the reducer does: a breakpoint on the system prompt (covering
 * tools + system) when that prefix clears the model's cacheable minimum, and a
 * second on the newest message of a multi-turn request. A caller who placed
 * their own markers is left alone. A conversation whose tools + system change
 * turn to turn loses its stamps until two stable turns in a row, as the
 * volatility guard does.
 *
 * Cost is counted in base-input-token units, so no price is needed: a read
 * costs `readMultiplier` per token, a write `writeMultiplier`, anything else 1.
 */
export function simulateStamp(
  records: readonly TimedFeatures[],
  economics: CacheEconomics = CACHE_5M,
): StampSimulation {
  const ordered = records
    .map((record, index) => ({ record, index, at: Date.parse(record.timestamp) }))
    .filter((item) => Number.isFinite(item.at))
    .sort((a, b) => a.at - b.at || a.index - b.index);

  const result: StampSimulation = {
    stampableRequests: 0, callerCachedRequests: 0, otherRequests: 0,
    baselineUnits: 0, stampedUnits: 0, inputSavingPercent: 0,
    writtenTokens: 0, readTokens: 0, readShare: 0,
    writesNeverRead: 0, belowMinimum: 0, guardWithheld: 0,
  };
  const entries: Entry[] = [];
  /** Per conversation (model + first message): last prefix seen and its stability streak. */
  const conversations = new Map<string, { prefix: string; stableStreak: number; suppressed: boolean }>();
  const ttlMs = economics.ttlSeconds * 1000;
  const readableAfterMs = (economics.readableAfterSeconds ?? 3) * 1000;

  ordered.forEach(({ record, at }, position) => {
    const f = record.features;
    // Whole-message sizes when the record has them: `inputTokensApprox` counts
    // plain text only and misses tool calls and tool results, which are most
    // of an agent's input.
    const sized = f.messageTokensApprox !== undefined && f.messageTokensApprox.length > 0;
    const total = sized
      ? f.toolSchemaTokensApprox + (f.roleTokensApprox.system ?? 0) +
        f.messageTokensApprox!.reduce((sum, value) => sum + value, 0)
      : Math.max(0, f.inputTokensApprox);
    result.baselineUnits += total;
    const claude = f.provider === "anthropic" && /claude/i.test(f.model);
    if (!claude) {
      result.otherRequests += 1;
      result.stampedUnits += total;
      return;
    }
    if ((f.cacheControlMarkers ?? 0) > 0) {
      result.callerCachedRequests += 1;
      result.stampedUnits += total; // MESH changes nothing here; the caller's own caching is theirs
      return;
    }
    result.stampableRequests += 1;

    const systemTokens = f.roleTokensApprox.system ?? 0;
    // With prefix repair on, the stamp covers the system prompt minus the
    // per-request lines repair moves behind the breakpoint.
    const volatileTail = (f.volatilePrefixLines ?? 0) > 0 && f.repairedPrefixHash !== undefined;
    const prefixHash = volatileTail ? f.repairedPrefixHash! : f.stablePrefixHash;
    const prefixTokens = volatileTail
      ? Math.min(f.repairedPrefixTokensApprox ?? 0, f.toolSchemaTokensApprox + systemTokens)
      : f.toolSchemaTokensApprox + systemTokens;
    const messageHashes = f.messageHashes ?? [];
    const messageTokens = f.messageTokensApprox ?? [];
    const chain = [prefixHash, ...messageHashes];
    const sizes = [prefixTokens, ...messageTokens];
    const minimum = stampMinimumTokens(f.model);

    // The volatility guard, per conversation.
    let guardAllows = true;
    const first = messageHashes[0];
    if (first !== undefined) {
      const key = `${f.model}\n${first}`;
      const seen = conversations.get(key);
      if (seen === undefined) {
        conversations.set(key, { prefix: prefixHash, stableStreak: 0, suppressed: false });
      } else {
        if (seen.prefix === prefixHash) {
          seen.stableStreak += 1;
          if (seen.suppressed && seen.stableStreak >= 2) seen.suppressed = false;
        } else {
          seen.prefix = prefixHash;
          seen.stableStreak = 0;
          seen.suppressed = true;
        }
        guardAllows = !seen.suppressed;
      }
    }
    if (!guardAllows) result.guardWithheld += 1;

    // Where the reducer would place breakpoints: chain positions (exclusive end).
    const breakpoints: number[] = [];
    if (guardAllows && systemTokens > 0) {
      if (prefixTokens >= minimum) breakpoints.push(1);
      else result.belowMinimum += 1;
    }
    // No message breakpoint behind a volatile tail: its prefix could never match.
    if (guardAllows && !volatileTail && messageHashes.length >= 2) {
      if (total >= minimum) breakpoints.push(chain.length);
      else if (!breakpoints.includes(1)) result.belowMinimum += 1;
    }
    if (breakpoints.length === 0) {
      result.stampedUnits += total;
      return;
    }

    // The longest live entry that is an exact prefix of this request.
    let hit: Entry | undefined;
    for (const entry of entries) {
      if (at - entry.lastUsedMs > ttlMs) continue;
      if (at < entry.readableAtMs) continue; // its writer has not answered yet
      if (entry.chain.length > chain.length) continue;
      if (hit !== undefined && entry.chain.length <= hit.chain.length) continue;
      let matches = true;
      for (let i = 0; i < entry.chain.length; i += 1) {
        if (entry.chain[i] !== chain[i]) { matches = false; break; }
      }
      if (matches) hit = entry;
    }
    const stampedEnd = breakpoints[breakpoints.length - 1]!;
    const cachedLength = hit === undefined ? 0 : Math.min(hit.chain.length, stampedEnd);
    const sumTo = (end: number): number => sizes.slice(0, end).reduce((sum, value) => sum + value, 0);
    const readTokens = sumTo(cachedLength);
    const writtenTokens = Math.max(0, sumTo(stampedEnd) - readTokens);
    const freshTokens = Math.max(0, total - readTokens - writtenTokens);
    if (hit !== undefined) {
      hit.lastUsedMs = at;
      hit.readBack = true;
    }
    result.readTokens += readTokens;
    result.writtenTokens += writtenTokens;
    result.stampedUnits += readTokens * economics.readMultiplier +
      writtenTokens * economics.writeMultiplier + freshTokens;

    // Each breakpoint leaves an entry a later request can read.
    for (const end of breakpoints) {
      const existing = entries.find((entry) => entry.chain.length === end &&
        entry.chain.every((value, i) => value === chain[i]));
      if (existing !== undefined && at - existing.lastUsedMs <= ttlMs) {
        existing.lastUsedMs = at;
      } else {
        if (existing !== undefined) entries.splice(entries.indexOf(existing), 1);
        entries.push({
          chain: chain.slice(0, end), sizes: sizes.slice(0, end), lastUsedMs: at,
          readableAtMs: at + readableAfterMs, writer: position, readBack: false,
        });
      }
    }
    // Keep the working set small: expired entries can never be read again.
    if (entries.length > 2_000) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (at - entries[i]!.lastUsedMs > ttlMs) entries.splice(i, 1);
      }
    }
  });

  // A request "wasted" its write when none of the entries it created was read.
  const writers = new Map<number, boolean>();
  for (const entry of entries) writers.set(entry.writer, (writers.get(entry.writer) ?? false) || entry.readBack);
  for (const read of writers.values()) if (!read) result.writesNeverRead += 1;

  const stampedTokens = result.readTokens + result.writtenTokens;
  result.readShare = stampedTokens > 0 ? result.readTokens / stampedTokens : 0;
  result.inputSavingPercent = result.baselineUnits > 0
    ? ((result.baselineUnits - result.stampedUnits) / result.baselineUnits) * 100
    : 0;
  return result;
}

export type RateLeverId = "cache-ttl-5m" | "cache-ttl-1h" | "tool-result-json-compaction";

export type RateLeverAssessment = {
  lever: RateLeverId;
  verdict: "switch-on" | "leave-off";
  /** One plain sentence: why. */
  reason: string;
  /** Requests the assessment looked at. */
  requests: number;
  /**
   * Predicted change to the INPUT bill of the assessed traffic, in percent.
   * An estimate from request shapes and approximate token counts, not a
   * measurement; positive means cheaper.
   */
  predictedInputSavingPercent: number;
  /** For the cache levers: predicted share of stamped tokens that are reads. */
  predictedReadShare?: number;
};

export type RateAssessmentOptions = {
  /** Fewer requests than this is not enough to judge. */
  minimumRequests?: number;
  /** The stamp must be predicted to save at least this much of the input bill. */
  minimumSavingPercent?: number;
  /** The predicted read share must clear break-even by this factor. */
  breakEvenMargin?: number;
  /**
   * True when the provider's own usage figures already show cache reads or
   * writes on traffic MESH did not stamp: the customer is already caching, and
   * there is no saving here for MESH to add or to claim.
   */
  providerCacheAlreadySeen?: boolean;
};

const DEFAULTS = { minimumRequests: 20, minimumSavingPercent: 3, breakEvenMargin: 2 };

/**
 * Should the cache stamp be switched on for this traffic, and at which TTL?
 *
 * Deliberately conservative. It says "leave off" unless: there is enough
 * traffic to judge; the caller is not already caching; the predicted saving is
 * material; and the predicted read share is well clear of break-even, so a
 * workload near the edge (one-shot calls, calls minutes apart) is refused
 * rather than gambled on. The 1-hour TTL is preferred only when the 5-minute
 * one fails and the 1-hour one passes on its own, stricter, break-even.
 */
export function assessCacheStamp(
  records: readonly TimedFeatures[],
  options: RateAssessmentOptions = {},
): RateLeverAssessment {
  const minimumRequests = options.minimumRequests ?? DEFAULTS.minimumRequests;
  const minimumSavingPercent = options.minimumSavingPercent ?? DEFAULTS.minimumSavingPercent;
  const margin = options.breakEvenMargin ?? DEFAULTS.breakEvenMargin;

  const five = simulateStamp(records, CACHE_5M);
  const claude = five.stampableRequests + five.callerCachedRequests;
  const leaveOff = (reason: string, lever: RateLeverId = "cache-ttl-5m"): RateLeverAssessment => ({
    lever, verdict: "leave-off", reason, requests: claude,
    predictedInputSavingPercent: five.inputSavingPercent, predictedReadShare: five.readShare,
  });

  if (claude === 0) return leaveOff("No Claude Messages traffic: the stamp applies to nothing here.");
  if (claude < minimumRequests) {
    return leaveOff(`Only ${claude} Claude request(s) seen; ${minimumRequests} are needed to judge.`);
  }
  if (options.providerCacheAlreadySeen === true) {
    return leaveOff("The provider already reports cache reads or writes on this traffic: caching is already on, and there is nothing for MESH to add or claim.");
  }
  if (five.callerCachedRequests / claude > 0.05) {
    return leaveOff(`${five.callerCachedRequests} of ${claude} requests carry the caller's own cache markers: the stamp defers to them.`);
  }

  const passes = (simulation: StampSimulation, economics: CacheEconomics): boolean =>
    simulation.inputSavingPercent >= minimumSavingPercent &&
    simulation.readShare >= Math.min(0.95, breakEvenReadShare(economics) * margin);

  if (passes(five, CACHE_5M)) {
    return {
      lever: "cache-ttl-5m", verdict: "switch-on", requests: claude,
      predictedInputSavingPercent: five.inputSavingPercent, predictedReadShare: five.readShare,
      reason: `${(five.readShare * 100).toFixed(0)}% of the tokens a stamp would cover come back within 5 minutes ` +
        `(break-even is ${(breakEvenReadShare(CACHE_5M) * 100).toFixed(0)}%).`,
    };
  }
  const hour = simulateStamp(records, CACHE_1H);
  if (passes(hour, CACHE_1H)) {
    return {
      lever: "cache-ttl-1h", verdict: "switch-on", requests: claude,
      predictedInputSavingPercent: hour.inputSavingPercent, predictedReadShare: hour.readShare,
      reason: `Calls arrive too far apart for a 5-minute cache, but ${(hour.readShare * 100).toFixed(0)}% of stamped ` +
        `tokens come back within the hour (break-even is ${(breakEvenReadShare(CACHE_1H) * 100).toFixed(0)}%).`,
    };
  }
  if (five.stampableRequests > 0 && five.readTokens + five.writtenTokens === 0) {
    return leaveOff("No request has a prefix large enough to cache: a stamp would be a no-op.");
  }
  if (five.inputSavingPercent < 0) {
    return leaveOff(`A stamp is predicted to RAISE the input bill by ${Math.abs(five.inputSavingPercent).toFixed(1)}%: ` +
      "writes are paid for and too few are read back before they expire.");
  }
  return leaveOff(`Too close to break-even to switch on unasked: predicted saving ${five.inputSavingPercent.toFixed(1)}%, ` +
    `read share ${(five.readShare * 100).toFixed(0)}% against a required ${(breakEvenReadShare(CACHE_5M) * margin * 100).toFixed(0)}%.`);
}

/**
 * Is there enough indented JSON in this traffic's tool results for
 * `tool-result-json-compaction` to matter? Counts from the blind features.
 */
export function assessJsonToolResults(
  records: readonly TimedFeatures[],
  options: { minimumRequests?: number; minimumSavingPercent?: number } = {},
): RateLeverAssessment {
  const minimumRequests = options.minimumRequests ?? DEFAULTS.minimumRequests;
  const minimumSavingPercent = options.minimumSavingPercent ?? 1;
  let input = 0;
  let removable = 0;
  let withJson = 0;
  for (const { features } of records) {
    input += Math.max(0, features.inputTokensApprox);
    const json = features.jsonToolResults;
    if (json !== undefined && json.count > 0) {
      withJson += 1;
      removable += Math.max(0, json.removableTokensApprox);
    }
  }
  const percent = input > 0 ? (removable / input) * 100 : 0;
  const base = { lever: "tool-result-json-compaction" as const, requests: records.length, predictedInputSavingPercent: percent };
  if (records.length < minimumRequests) {
    return { ...base, verdict: "leave-off", reason: `Only ${records.length} request(s) seen; ${minimumRequests} are needed to judge.` };
  }
  if (percent < minimumSavingPercent) {
    return { ...base, verdict: "leave-off", reason: `Layout whitespace in JSON tool results is ${percent.toFixed(1)}% of input tokens: not worth a change.` };
  }
  return {
    ...base, verdict: "switch-on",
    reason: `${withJson} of ${records.length} requests carry JSON tool results whose layout whitespace is ${percent.toFixed(1)}% of input tokens.`,
  };
}

/** The provider-reported cache figures of ledger events, as far as this module needs them. */
export type CacheUsageEvent = {
  timestamp: string;
  uncachedInputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
};

export type RealisedCacheEffect = {
  requests: number;
  readTokens: number;
  writtenTokens: number;
  /** Units the provider charged for reads + writes, less what the same tokens cost uncached. Negative is a saving. */
  netUnits: number;
  /** netUnits as a percent of the uncached input bill. Negative is a saving, positive a loss. */
  netPercentOfInput: number;
};

/**
 * What the stamp actually did, from the PROVIDER'S usage figures on events at
 * or after `since`. This, not the prediction, decides a rollback.
 */
export function realisedCacheEffect(
  events: readonly CacheUsageEvent[],
  since: string,
  economics: CacheEconomics = CACHE_5M,
): RealisedCacheEffect {
  const from = Date.parse(since);
  let requests = 0;
  let read = 0;
  let written = 0;
  let uncached = 0;
  for (const event of events) {
    const at = Date.parse(event.timestamp);
    if (!Number.isFinite(at) || at < from) continue;
    requests += 1;
    read += Math.max(0, event.cachedInputTokens ?? 0);
    written += Math.max(0, event.cacheWriteInputTokens ?? 0);
    uncached += Math.max(0, event.uncachedInputTokens ?? 0);
  }
  const netUnits = read * (economics.readMultiplier - 1) + written * (economics.writeMultiplier - 1);
  const inputAtFullRate = read + written + uncached;
  return {
    requests, readTokens: read, writtenTokens: written, netUnits,
    netPercentOfInput: inputAtFullRate > 0 ? (netUnits / inputAtFullRate) * 100 : 0,
  };
}
