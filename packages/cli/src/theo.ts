/**
 * `mesh theo` — run one cycle of the autonomous token-engineer agent against the
 * traffic this machine has already seen, and persist what Theo learned.
 *
 * It reads two things the proxy already writes to the ledger directory:
 *   - the blind-feature spools (`*.features.jsonl`) — irreversible structure,
 *     never prompt content — which Theo folds into a workload profile (OBSERVE);
 *   - the ledger spools (`*.jsonl`) — provider-verbatim usage — for the mean
 *     output size and the realised, verified savings shown in the report.
 *
 * Theo then hypothesises, decides within his autonomy level, and saves his
 * memory beside the ledger. With `--gate <capture>` he also PROVES the queued
 * lossy levers: a sample of your own requests is replayed both ways against the
 * provider, and the measured saving and quality decide whether a lever is
 * proposed (recommend/test) or applied (optimise). Without `--gate` he only
 * queues them — the pure cycle never invents a proof.
 *
 * The feature spools and the ledger never leave your machine, and the gate
 * replays your captured requests with your own key; nothing is uploaded.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  lookupPrice,
  publishedModelPrices,
  recomputeInvoice,
  resolveModelId,
  verifyLedgerChain,
  type BillableEvent,
  type LedgerRecord,
  type TokenPrice,
} from "../../core/src/index.js";
import { blindToolId, type BlindFeatures } from "../../sdk-js/src/blind-features.js";
import {
  acceptProposal,
  createTheoMemory,
  observeToolUse,
  observeWorkload,
  recentDriftRates,
  reconsiderLever,
  rejectProposal,
  runTheoCycle,
  theoLeverIds,
  type TheoAutonomyLevel,
  type TheoCycleResult,
  type TheoMemory,
  type TheoProposalDecision,
  type TrialEvidence,
} from "../../sdk-js/src/theo-agent.js";
import {
  defaultTheoMemoryPath,
  loadTheoMemory,
  saveTheoMemory,
} from "../../sdk-js/src/theo-agent-store.js";
import { proveCandidates } from "../../sdk-js/src/theo-gate.js";
import { asBundle, effectiveQualityCeiling, keptOperatorLevers, leverOnTrial, mergePolicyIntoBundle, type TheoPolicy, type TheoPolicyBundle } from "../../sdk-js/src/theo-policy.js";

const USAGE = `Usage: mesh theo [options]

  Run one cycle of Theo, the autonomous token-engineer, over the traffic MESH has
  already metered on this machine, and save what he learned.

  --autonomy <level>  observe | recommend | test | optimise. Default: recommend.
                        observe   — find opportunities, change nothing.
                        recommend — apply lossless; propose proven lossy levers.
                        test      — also queue the next lossy levers to prove.
                        optimise  — auto-apply a lossy lever once it is proven.
  --customer <id>     Which environment's memory to use. Default: local.
  --route <matcher>   With --apply, land the policy as this route's override
                        (model id: exact, a trailing-* prefix, or *) instead of
                        the default — other routes are preserved. Default: none.
  --ledger <dir>      Ledger directory to read. Default ~/.mesh/ledger.
  --gate <file>       Prove the queued lossy levers by replaying this JSONL
                        sample of your OWN requests through the provider. Each
                        line is a request, or {"request":...,"response":...}.
                        Needs ANTHROPIC_API_KEY / OPENAI_API_KEY, or --provider-url.
  --provider-url <u>  Send replay calls here instead of the provider's default
                        endpoint (e.g. a local mock, or your running proxy).
  --gate-key-file <p> Read the provider key for the gate from this file (0600)
                        instead of the environment — for the unattended daemon,
                        which has no shell env. Only the path is stored, never
                        the key. Precedence: --provider-url > this > env var.
  --max-samples <n>   Cap how many captured requests to replay. Default 20.
  --max-gate-calls <n> Exploration budget: the most paid provider calls one gate
                        run may make (default 200). The sample is trimmed to fit.
  --quality-ceiling <p> Tighten the quality ceiling to p% (default 2). Lower =
                        more cautious. A value above the current ceiling is
                        ignored unless you also pass --allow-looser-ceiling.
  --allow-looser-ceiling  Let --quality-ceiling RAISE the ceiling. Never above
                        the hard maximum of 5%, whatever you pass.
  --watch <interval>  Keep running: re-run the cycle every interval (e.g. 15m,
                        30s, 1h) until you stop it with Ctrl-C — Theo never stops.
  --max-ticks <n>     In --watch mode, stop after n cycles (default: unlimited).
  --apply             Write Theo's decided policy to ~/.mesh/theo-policy.json,
                        the proxy's control file. A running proxy applies it to
                        conversations that start from then on; no restart needed.
  --proposals         List the proven levers waiting for your answer, and stop.
  --accept <lever>    Say yes to a proposal: the lever goes live in the policy
                        and Theo watches it for drift. Refused if its proof no
                        longer fits the ceiling. To limit it to one route, run
                        that route as its own environment (--customer <name>
                        --route <matcher>).
  --reject <lever>    Say no to a proposal. Theo stops proving and proposing it.
  --reconsider <lever> Undo a --reject, so Theo may prove and propose it again.
  --help              Show this message.

Theo never enables a saving he has not proven on your own traffic within your
quality ceiling. Without --gate, lossy levers are only proposed or queued; with
it, a proven lever is proposed (recommend/test) or applied (optimise).`;

const AUTONOMY_LEVELS: readonly TheoAutonomyLevel[] = ["observe", "recommend", "test", "optimise"];

export type TheoRunOptions = {
  ledgerDir: string;
  customer: string;
  /** When set with --apply, land the policy as this route's override (matched on
   * the model id: exact, a trailing-`*` prefix, or `*`); otherwise the default. */
  route?: string;
  autonomy?: TheoAutonomyLevel;
  gate?: string;
  providerUrl?: string;
  /** Path to a file holding the provider key for the UNATTENDED gate (the daemon
   * has no shell env). Only the path is stored; the key is read at gate time. */
  gateKeyFile?: string;
  maxSamples: number;
  apply: boolean;
  /** Exploration budget: max paid provider calls per gate run. Default 200. */
  maxGateCalls?: number;
  /** Requested quality ceiling (percent). Lowers the current one; raising needs
   * `allowLooserCeiling`. Clamped to the hard max either way. */
  qualityCeilingPercent?: number;
  /** Explicit opt-in for `qualityCeilingPercent` to raise the ceiling. */
  allowLooserCeiling?: boolean;
  /** Print only what needs attention (used when Theo runs beside `mesh start`). */
  quiet?: boolean;
  /** The customer's answer to a proposal, or a request to list them. */
  accept?: string;
  reject?: string;
  reconsider?: string;
  listProposals?: boolean;
  /** Where the proxy's policy file lives. Default ~/.mesh/theo-policy.json. */
  policyPath?: string;
  /** Set only by the `--watch` CLI path; the daemon drives its own interval. */
  watchMs?: number;
  maxTicks?: number;
};

/** Default exploration budget — caps a gate run's paid provider calls. */
const DEFAULT_MAX_GATE_CALLS = 200;

/** Print the auto-apply caution at most once per process. */
let warnedOptimise = false;

function parse(argv: string[]): TheoRunOptions {
  const args: TheoRunOptions = { customer: "local", ledgerDir: join(homedir(), ".mesh", "ledger"), maxSamples: 20, apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]!;
    if (key === "--help" || key === "-h") {
      console.log(USAGE);
      process.exit(0);
    }
    if (key === "--apply") { args.apply = true; continue; }
    if (key === "--proposals") { args.listProposals = true; continue; }
    if (key === "--allow-looser-ceiling") { args.allowLooserCeiling = true; continue; }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${key} needs a value.`);
    index += 1;
    switch (key) {
      case "--autonomy": {
        if (!(AUTONOMY_LEVELS as readonly string[]).includes(value)) {
          throw new Error(`--autonomy must be one of: ${AUTONOMY_LEVELS.join(", ")}.`);
        }
        args.autonomy = value as TheoAutonomyLevel;
        break;
      }
      case "--customer": args.customer = value; break;
      case "--route": args.route = value; break;
      case "--accept": args.accept = value; break;
      case "--reject": args.reject = value; break;
      case "--reconsider": args.reconsider = value; break;
      case "--ledger": args.ledgerDir = resolve(value); break;
      case "--gate": args.gate = resolve(value); break;
      case "--provider-url": args.providerUrl = value; break;
      case "--gate-key-file": args.gateKeyFile = resolve(value); break;
      case "--max-samples": {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new Error("--max-samples must be a positive integer.");
        args.maxSamples = n;
        break;
      }
      case "--max-gate-calls": {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new Error("--max-gate-calls must be a positive integer.");
        args.maxGateCalls = n;
        break;
      }
      case "--quality-ceiling": {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0) throw new Error("--quality-ceiling must be a non-negative percent.");
        args.qualityCeilingPercent = n;
        break;
      }
      case "--watch": args.watchMs = parseDuration(value); break;
      case "--max-ticks": {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new Error("--max-ticks must be a positive integer.");
        args.maxTicks = n;
        break;
      }
      default: throw new Error(`Unknown option: ${key}. See --help.`);
    }
  }
  const decisions = [args.accept, args.reject, args.reconsider].filter((value) => value !== undefined).length +
    (args.listProposals ? 1 : 0);
  if (decisions > 1) throw new Error("Use one of --proposals, --accept, --reject, --reconsider at a time.");
  if (args.allowLooserCeiling && args.qualityCeilingPercent === undefined) {
    throw new Error("--allow-looser-ceiling needs --quality-ceiling <p>.");
  }
  const scope = routeScopeProblem(args);
  if (scope !== undefined) throw new Error(scope);
  return args;
}

/** The environment the background service (`mesh start` / `mesh install`) runs. */
const BACKGROUND_CUSTOMER = "local";

/**
 * Why a route-only loosening cannot be honoured, or undefined if it can.
 *
 * Theo keeps ONE policy per environment (`--customer`), and the background
 * service writes the `local` environment's policy to the DEFAULT route on every
 * cycle. So accepting a lossy lever, or raising the ceiling, "for one route" in
 * `local` would reach every route within one interval. Rather than promise a
 * scope that will not hold, refuse and say how to get it: give the route its
 * own environment.
 */
export function routeScopeProblem(
  args: Pick<TheoRunOptions, "route" | "customer" | "accept" | "allowLooserCeiling">,
): string | undefined {
  if (args.route === undefined || args.customer !== BACKGROUND_CUSTOMER) return undefined;
  const what = args.accept !== undefined
    ? "accept a lever"
    : args.allowLooserCeiling
      ? "raise the ceiling"
      : undefined;
  if (what === undefined) return undefined;
  return `Cannot ${what} for route '${args.route}' only in the '${BACKGROUND_CUSTOMER}' environment: the background ` +
    "service applies that environment to the default route, so the change would spread to every route. " +
    `Give the route its own environment: add --customer <name> alongside --route ${args.route}.`;
}

/**
 * Decide the ceiling a `--quality-ceiling` request leads to. Lowering always
 * takes effect. Raising is ignored unless explicitly allowed, and is clamped to
 * the hard maximum regardless — so the flag alone can only make Theo more
 * cautious. Pure.
 */
export function resolveQualityCeiling(
  currentPercent: number,
  requestedPercent: number,
  allowLooser: boolean,
): { ceilingPercent: number; note?: string } {
  const current = effectiveQualityCeiling(currentPercent);
  const requested = effectiveQualityCeiling(requestedPercent);
  const clamped = requested !== requestedPercent
    ? ` (${requestedPercent}% is outside the allowed range; using ${requested}%)`
    : "";
  if (requested <= current) {
    return { ceilingPercent: requested, ...(clamped ? { note: `Quality ceiling set to ${requested}%${clamped}.` } : {}) };
  }
  if (!allowLooser) {
    return {
      ceilingPercent: current,
      note: `--quality-ceiling ${requestedPercent} is looser than the current ${current}% and was ignored. ` +
        "Add --allow-looser-ceiling to raise it (never above 5%).",
    };
  }
  return { ceilingPercent: requested, note: `Quality ceiling RAISED from ${current}% to ${requested}%${clamped}.` };
}

/**
 * The deployment's key for blind features, when this machine has one: beside
 * the ledger folder (`~/.mesh/blind.key`), where `mesh start` keeps it.
 */
export function readBlindKey(ledgerDir: string): string | undefined {
  for (const path of [join(dirname(ledgerDir), "blind.key"), join(homedir(), ".mesh", "blind.key")]) {
    try {
      const key = readFileSync(path, "utf8").trim();
      if (key !== "") return key;
    } catch { /* not there: try the next place */ }
  }
  return undefined;
}

/** Read the blind-feature spools into the features Theo observes. */
function readFeatures(ledgerDir: string): BlindFeatures[] {
  const files = readdirSync(ledgerDir).filter((file) => file.endsWith(".features.jsonl"));
  const features: BlindFeatures[] = [];
  for (const file of files) {
    for (const line of readFileSync(join(ledgerDir, file), "utf8").trim().split(/\r?\n/)) {
      if (line.trim() === "") continue;
      try {
        const record = JSON.parse(line) as { features?: BlindFeatures };
        if (record.features && typeof record.features === "object") features.push(record.features);
      } catch {
        // A malformed feature line is skipped; it can never affect correctness.
      }
    }
  }
  return features;
}

/**
 * What the ledger shows for each lever on a live trial, counted over the
 * requests since the trial began on which the lever actually acted (a
 * conversation that started earlier keeps the policy it started with). The
 * saving is the lever's own recorded saving as a share of what those requests
 * would have cost without it.
 */
export function trialEvidence(policy: TheoPolicy, events: readonly BillableEvent[]): Record<string, TrialEvidence> {
  const evidence: Record<string, TrialEvidence> = {};
  for (const lever of policy.levers) {
    if (!leverOnTrial(lever) || lever.trial === undefined) continue;
    const startedAt = lever.trial.startedAt;
    const acted = events.filter((event) => event.timestamp >= startedAt && event.levers.some((applied) => applied.leverId === lever.lever));
    const rates = recentDriftRates(acted, Math.max(1, acted.length));
    let savedUsd = 0;
    let actualUsd = 0;
    for (const event of acted) {
      actualUsd += event.actualUsd ?? 0;
      for (const applied of event.levers) if (applied.leverId === lever.lever) savedUsd += applied.savedUsd ?? 0;
    }
    evidence[lever.lever] = {
      requests: acted.length,
      retryRate: rates.retryRate,
      failureRate: rates.failureRate,
      ...(savedUsd + actualUsd > 0 ? { savingPercent: (savedUsd / (savedUsd + actualUsd)) * 100 } : {}),
    };
  }
  return evidence;
}

/** Read the chain-verified ledger events (tampered spools excluded). */
function readLedgerEvents(ledgerDir: string): BillableEvent[] {
  const files = readdirSync(ledgerDir).filter(
    (file) => file.endsWith(".jsonl") && !file.endsWith(".features.jsonl"),
  );
  const events: BillableEvent[] = [];
  for (const file of files) {
    const records: LedgerRecord[] = [];
    for (const line of readFileSync(join(ledgerDir, file), "utf8").trim().split(/\r?\n/)) {
      if (line.trim() === "") continue;
      try { records.push(JSON.parse(line) as LedgerRecord); } catch { /* skip */ }
    }
    if (records.length === 0) continue;
    if (!verifyLedgerChain(records).ok) continue; // never fold a broken chain into the number
    for (const record of records) events.push(record.event);
  }
  return events;
}

/** The most frequent (provider, model) across the sample — the price to rank by. */
function dominantModel(features: readonly BlindFeatures[]): { provider: string; model: string } {
  const counts = new Map<string, number>();
  for (const f of features) counts.set(`${f.provider}|${f.model}`, (counts.get(`${f.provider}|${f.model}`) ?? 0) + 1);
  let best = "";
  let bestCount = -1;
  for (const [key, count] of counts) if (count > bestCount) { best = key; bestCount = count; }
  const [provider = "unknown", model = "unknown"] = best.split("|");
  return { provider, model };
}

/** Resolve a raw model id to its catalogue price, or undefined if unpriced. */
function lookupResolved(provider: string, rawModelId: string, at: string): TokenPrice | undefined {
  if (provider !== "anthropic" && provider !== "openai") return undefined;
  const resolved = resolveModelId(publishedModelPrices, provider, rawModelId);
  if (resolved.status !== "resolved") return undefined;
  const found = lookupPrice(publishedModelPrices, { provider, model: resolved.model, at });
  return found.status === "unpriced" ? undefined : found.price;
}

/** A price to rank candidates by. Falls back to the Sonnet 5.5 rate for an
 * unpriced model — used only for ORDERING hypotheses, never to bill anything. */
function priceForRanking(provider: string, model: string, at: string): { price: TokenPrice; note?: string } {
  const direct = lookupResolved(provider, model, at);
  if (direct) return { price: direct };
  const fallback = lookupResolved("anthropic", "claude-sonnet-5-5", at);
  if (!fallback) throw new Error("No catalogue price available to rank candidates.");
  return { price: fallback, note: `${provider}/${model} is unpriced; ranked using the Sonnet 5.5 rate (ordering only).` };
}

function meanOutputTokens(events: readonly BillableEvent[]): number {
  const outputs = events.map((event) => event.usage?.outputTokens ?? 0).filter((value) => value > 0);
  if (outputs.length === 0) return 0;
  return outputs.reduce((sum, value) => sum + value, 0) / outputs.length;
}

type Capture = { requests: unknown[]; baselineResponses?: unknown[] };

/** Read a replay capture: each line is a request, or {request, response?}. When
 * every row carries a response, they are returned as recorded baselines so the
 * baseline run need not be paid for again. */
function readCapture(path: string, maxSamples: number): Capture {
  const requests: unknown[] = [];
  const responses: unknown[] = [];
  let everyRowHasResponse = true;
  for (const line of readFileSync(path, "utf8").trim().split(/\r?\n/)) {
    if (line.trim() === "") continue;
    if (requests.length >= maxSamples) break;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (row !== null && typeof row === "object" && !Array.isArray(row) && "request" in (row as Record<string, unknown>)) {
      const record = row as Record<string, unknown>;
      requests.push(record.request);
      if (record.response !== undefined) responses.push(record.response);
      else everyRowHasResponse = false;
    } else {
      requests.push(row);
      everyRowHasResponse = false;
    }
  }
  return everyRowHasResponse && responses.length === requests.length && requests.length > 0
    ? { requests, baselineResponses: responses }
    : { requests };
}

/** The provider call the gate replays through: POST the request, return the JSON.
 * Uses --provider-url when given (a local mock or your proxy), else the provider
 * default endpoint, with the key read from the environment. */
/**
 * Read a provider key from a file for the UNATTENDED gate (the daemon runs under
 * launchd, which does NOT inherit the shell env, so `process.env.*_API_KEY` is
 * empty there). The key stays in a file the operator controls — only its PATH is
 * ever stored (in the launchd plist), never the key itself, and it is never
 * logged. Refuses a file group/other can read, so a stray `chmod` can't leak it.
 * Returns a reason instead of throwing; the gate degrades to "no key" gracefully.
 */
export function readGateKey(path: string): { key?: string; reason?: string } {
  if (!existsSync(path)) return { reason: `gate key file ${path} not found` };
  try {
    const stat = statSync(path);
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      return { reason: `gate key file ${path} is group/other-readable — run \`chmod 600 ${path}\`` };
    }
    const key = readFileSync(path, "utf8").trim();
    if (key === "") return { reason: `gate key file ${path} is empty` };
    return { key };
  } catch (error) {
    return { reason: `gate key file ${path} unreadable: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function makeProviderCall(provider: string, providerUrl: string | undefined, keyOverride?: string): (request: unknown) => Promise<unknown> {
  const anthropic = provider !== "openai";
  const url = providerUrl ?? (anthropic
    ? "https://api.anthropic.com/v1/messages"
    : "https://api.openai.com/v1/chat/completions");
  const key = keyOverride ?? (anthropic ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY);
  return async (request: unknown): Promise<unknown> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (anthropic) {
      if (key) headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
    } else if (key) {
      headers.authorization = `Bearer ${key}`;
    }
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(request) });
    if (!response.ok) throw new Error(`provider replied ${response.status}`);
    return response.json();
  };
}

export async function runTheoOnce(args: TheoRunOptions): Promise<TheoCycleResult | undefined> {
  const now = new Date().toISOString();
  const at = now.slice(0, 10);
  const say = (line: string): void => { if (!args.quiet) console.log(line); };

  if (!existsSync(args.ledgerDir)) {
    say(`No ledger at ${args.ledgerDir} yet — run \`mesh start\` and use Claude Code, then run \`mesh theo\` again.`);
    return undefined;
  }

  const features = readFeatures(args.ledgerDir);
  if (features.length === 0) {
    say(`No traffic observed yet in ${args.ledgerDir} — Theo needs some requests to learn from.`);
    say("Run `mesh start`, use Claude Code for a bit, then run `mesh theo` again.");
    return undefined;
  }

  const events = readLedgerEvents(args.ledgerDir);
  const { provider, model } = dominantModel(features);
  const { price, note } = priceForRanking(provider, model, at);
  const profile = observeWorkload(features, {
    name: `${provider}/${model}`,
    outputTokensMean: meanOutputTokens(events),
  });

  // The behavioural-drift signals, over the most recent window of requests (not
  // the whole history, which would dilute a fresh regression): the share that
  // were retries (the proxy flags byte-identical repeats) and the share that
  // failed at the provider. A rise in either after a lever is applied is how
  // Theo detects a quality regression and rolls the lever back.
  const { retryRate, failureRate } = recentDriftRates(events);
  const invoice = events.length > 0 ? recomputeInvoice(events, { feePercent: 1 }) : undefined;
  const memoryPath = defaultTheoMemoryPath(args.ledgerDir, args.customer);
  const existing = loadTheoMemory(memoryPath);
  const autonomy: TheoAutonomyLevel = args.autonomy ?? existing?.autonomy ?? "recommend";
  if (autonomy === "optimise" && !warnedOptimise) {
    warnedOptimise = true;
    console.log(
      "⚠ Theo autonomy is OPTIMISE — proven lossy levers are AUTO-APPLIED (within your quality ceiling). " +
      "Use --autonomy recommend to require your approval first. Not advised on real traffic until the gate's " +
      "quality graders are validated on it.",
    );
  }
  // Build this cycle's working memory from what is on disk. A requested ceiling
  // lowers the stored one; raising it needs the explicit --allow-looser-ceiling,
  // and the hard cap binds either way (see resolveQualityCeiling).
  let ceilingNote: string | undefined;
  const prepare = (stored: TheoMemory | null): TheoMemory => {
    const base = stored ? { ...stored, autonomy } : createTheoMemory(args.customer, autonomy, now);
    if (args.qualityCeilingPercent === undefined) return base;
    const resolved = resolveQualityCeiling(
      base.policy.qualityCeilingPercent,
      args.qualityCeilingPercent,
      args.allowLooserCeiling === true,
    );
    ceilingNote = resolved.note;
    if (resolved.ceilingPercent === base.policy.qualityCeilingPercent) return base;
    return { ...base, policy: { ...base.policy, qualityCeilingPercent: resolved.ceilingPercent } };
  };
  let memory = prepare(existing);

  const observation = {
    profile,
    price,
    retryRate,
    failureRate,
    // Which tools the workload sends and which it calls, by keyed hash.
    toolUse: observeToolUse(features),
    // What the ledger shows for any lever running on a live trial, since it began.
    trials: trialEvidence(memory.policy, events),
    ...(invoice ? { realisedSavingsUsd: invoice.netVerifiedSavingsUsd } : {}),
  };

  // Prove the queued lossy levers if a replay capture was supplied. A dry cycle
  // first tells us which levers are queued; those are proven on the sample, and
  // the real cycle below then decides what to do with the proofs.
  let proofs: Awaited<ReturnType<typeof proveCandidates>>["proofs"] = [];
  let gateSummary: string | undefined;
  if (args.gate) {
    const { requests, baselineResponses } = readCapture(args.gate, args.maxSamples);
    // Key precedence: an explicit --provider-url endpoint injects its own key; else
    // a --gate-key-file (the daemon's path, since launchd has no shell env); else
    // the shell env (foreground `mesh theo`). The file's read is reported, never
    // the key. A key-file problem degrades the gate, it never crashes the daemon.
    let gateKey: string | undefined;
    let gateKeyNote: string | undefined;
    if (!args.providerUrl && args.gateKeyFile) {
      const resolved = readGateKey(args.gateKeyFile);
      gateKey = resolved.key;
      gateKeyNote = resolved.reason;
    }
    const envKey = provider === "openai" ? process.env.OPENAI_API_KEY : process.env.ANTHROPIC_API_KEY;
    const haveKey = args.providerUrl !== undefined || gateKey !== undefined || envKey !== undefined;
    if (requests.length === 0) {
      gateSummary = `No requests found in ${args.gate}; nothing to prove.`;
    } else if (!haveKey) {
      gateSummary = gateKeyNote
        ? `${gateKeyNote}. Fix it, or set ANTHROPIC_API_KEY / OPENAI_API_KEY, or pass --provider-url.`
        : "Set ANTHROPIC_API_KEY / OPENAI_API_KEY, pass --gate-key-file <path>, or --provider-url, to run the gate.";
    } else {
      const queuedHypotheses = runTheoCycle(memory, { observation }, now).memory.hypotheses;
      const queued = queuedHypotheses.map((h) => h.lever);
      const queuedParams = Object.fromEntries(queuedHypotheses.flatMap((h) => (h.params !== undefined ? [[h.lever, h.params]] : [])));
      // A lever that names tools by keyed hash is replayed with the same key the proxy observes under.
      const blindKey = readBlindKey(args.ledgerDir);
      if (queued.length === 0) {
        gateSummary = "No queued lossy levers to prove.";
      } else {
        const proven = await proveCandidates({
          levers: queued,
          params: queuedParams,
          ...(blindKey !== undefined ? { toolIdOf: (name: string) => blindToolId(name, blindKey) } : {}),
          requests,
          call: makeProviderCall(provider, args.providerUrl, gateKey),
          price,
          maximumQualityDrop: memory.policy.qualityCeilingPercent / 100,
          maxProviderCalls: args.maxGateCalls ?? DEFAULT_MAX_GATE_CALLS,
          ...(baselineResponses ? { baselineResponses } : {}),
          now,
        });
        proofs = proven.proofs;
        const bits = [`replayed ${Math.min(requests.length, proven.calls)} request(s) in ${proven.calls} provider call(s)`];
        if (proven.note) bits.push(proven.note);
        if (proven.proofs.length > 0) bits.push(`proved: ${proven.proofs.map((p) => p.lever).join(", ")}`);
        for (const rejection of proven.rejections) bits.push(`rejected ${rejection.lever}: ${rejection.reason}`);
        gateSummary = bits.join("\n  ");
      }
    }
  }

  // The gate can take minutes of provider calls. Re-read memory now so an answer
  // the customer gave meanwhile (`mesh theo --accept/--reject`) is built on, not
  // overwritten. Nothing awaits between this read and the save below.
  if (args.gate) memory = prepare(loadTheoMemory(memoryPath));

  // With no capture to replay, nothing lossy can be proven by the gate this
  // cycle: Theo may then offer a live trial of what is safe to try that way.
  const result = runTheoCycle(memory, { observation: { ...observation, trials: trialEvidence(memory.policy, events) }, proofs, offerTrials: args.gate === undefined }, now);

  saveTheoMemory(memoryPath, result.memory);

  say(result.report);
  if (note) say(`\nNote: ${note}`);
  if (ceilingNote) say(`\nCeiling: ${ceilingNote}`);
  if (gateSummary) say(`\nGate:\n  ${gateSummary}`);

  const gate = result.actions.find((action) => action.kind === "gate-requested");
  if (!args.gate && gate && gate.kind === "gate-requested") {
    say(`\nQueued to prove (re-run with --gate <capture> to prove them): ${gate.levers.join(", ")}.`);
  }
  if (result.memory.proposals.length > 0) say(`\n${renderProposals(result.memory)}`);
  say(`\nMemory saved to ${memoryPath}`);

  if (args.apply) {
    const { policyPath, kept } = applyPolicyToProxy(result.memory.policy, args.route, args.policyPath);
    const where = args.route ? `route '${args.route}'` : "the default route";
    say(`Applied policy to ${where} in ${policyPath} — a running proxy applies it to conversations that start from now on.`);
    if (kept.length > 0) say(keptLeversLine(kept));
  }
  return result;
}

/** The open proposals, each with the exact command that answers it. */
function renderProposals(memory: TheoMemory): string {
  const lines: string[] = [];
  if (memory.proposals.length === 0) {
    lines.push("No proposals are waiting for an answer.");
  } else {
    lines.push("Proposals awaiting your answer:");
    for (const proposal of memory.proposals) {
      lines.push(`  - ${proposal.message}`);
      lines.push(`      yes: mesh theo --accept ${proposal.lever}    no: mesh theo --reject ${proposal.lever}`);
    }
  }
  const declined = memory.declined ?? [];
  if (declined.length > 0) {
    lines.push(`Declined earlier: ${declined.join(", ")} (undo with: mesh theo --reconsider <lever>).`);
  }
  return lines.join("\n");
}

/**
 * Carry out the customer's answer to a proposal (`--accept`, `--reject`,
 * `--reconsider`) or list what is open (`--proposals`). No cycle runs and no
 * provider is called. Accepting writes the policy file, so a running proxy
 * enforces the lever on conversations that start from then on. Throws with the reason when the
 * answer cannot be carried out.
 */
export function runTheoDecision(args: TheoRunOptions): void {
  const memoryPath = defaultTheoMemoryPath(args.ledgerDir, args.customer);
  const memory = loadTheoMemory(memoryPath);
  if (memory === null) {
    throw new Error(`Theo has not run for '${args.customer}' yet, so there is nothing to decide. Run \`mesh theo\` first.`);
  }
  if (args.listProposals) {
    console.log(renderProposals(memory));
    return;
  }
  const scope = routeScopeProblem(args);
  if (scope !== undefined) throw new Error(scope);
  const now = new Date().toISOString();
  let decision: TheoProposalDecision;
  if (args.accept !== undefined) {
    // The baseline a later rise is judged against: today's recent rates.
    decision = acceptProposal(memory, args.accept, recentDriftRates(readLedgerEvents(args.ledgerDir)), now);
  } else if (args.reject !== undefined) {
    decision = rejectProposal(memory, args.reject, now);
  } else {
    decision = reconsiderLever(memory, args.reconsider ?? "", now);
  }
  if (!decision.ok) throw new Error(decision.reason);
  saveTheoMemory(memoryPath, decision.memory);
  console.log(decision.message);
  if (args.accept !== undefined) {
    const { policyPath, kept } = applyPolicyToProxy(decision.memory.policy, args.route, args.policyPath);
    const where = args.route ? `route '${args.route}'` : "the default route";
    console.log(`Live on ${where} via ${policyPath} — a running proxy applies it to conversations that start from now on.`);
    if (kept.length > 0) console.log(keptLeversLine(kept));
  }
}

/** Parse an interval like "30s", "15m", "1h", "500ms", or a bare number of seconds. */
export function parseDuration(text: string): number {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(text.trim());
  if (!match) throw new Error(`Invalid --watch interval "${text}". Use e.g. 30s, 15m, 1h.`);
  const amount = Number(match[1]);
  const unit = match[2] ?? "s";
  const multiplier = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  const ms = amount * multiplier;
  if (ms <= 0) throw new Error("The --watch interval must be positive.");
  return ms;
}

/**
 * Run a tick repeatedly on an interval — the "never stops looking" loop. Pure
 * glue over an injected `tick` and `sleep`, so it is deterministically testable:
 * it sleeps BETWEEN ticks, never after the last, and stops on `shouldStop` or
 * once `maxTicks` is reached. Returns how many ticks ran.
 */
export async function theoWatch(options: {
  tick: (iteration: number) => Promise<void>;
  intervalMs: number;
  maxTicks?: number;
  sleep?: (ms: number) => Promise<void>;
  shouldStop?: () => boolean;
}): Promise<number> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const stopped = (): boolean => options.shouldStop?.() ?? false;
  let ticks = 0;
  while (!stopped()) {
    await options.tick(ticks);
    ticks += 1;
    if (options.maxTicks !== undefined && ticks >= options.maxTicks) break;
    if (stopped()) break;
    await sleep(options.intervalMs);
  }
  return ticks;
}

/**
 * Write Theo's policy to the proxy's control file (~/.mesh/theo-policy.json),
 * MERGING it into any existing bundle rather than overwriting it. With a `route`,
 * the policy lands as that route's override; without one, as the bundle's default.
 * Either way every OTHER route is preserved, so optimising one model never wipes
 * another model's proven policy.
 *
 * Levers a person added to the file by hand are kept too. Theo's policy comes
 * from his own memory and has never heard of them, and this runs on every
 * background cycle of `mesh start`, so without that an opt-in lever would be
 * gone within one cycle of the first traffic. Returns the ids it kept.
 */
function applyPolicyToProxy(
  policy: TheoPolicy,
  route: string | undefined,
  path?: string,
): { policyPath: string; kept: string[] } {
  const policyPath = path ?? join(homedir(), ".mesh", "theo-policy.json");
  mkdirSync(dirname(policyPath), { recursive: true });
  let existing: TheoPolicyBundle | undefined;
  if (existsSync(policyPath)) {
    try {
      existing = asBundle(JSON.parse(readFileSync(policyPath, "utf8")) as TheoPolicy | TheoPolicyBundle);
    } catch {
      existing = undefined; // a corrupt file is replaced, not merged into
    }
  }
  const owned = theoLeverIds();
  const kept = keptOperatorLevers(existing, policy, route, owned).map((lever) => lever.lever);
  const bundle = mergePolicyIntoBundle(existing, policy, route, new Date().toISOString(), { theoLeverIds: owned });
  writeFileSync(policyPath, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
  return { policyPath, kept };
}

/** One line telling the user which of their own levers were left in place. */
function keptLeversLine(kept: string[]): string {
  return `Kept ${kept.length === 1 ? "the lever" : "the levers"} you added by hand: ${kept.join(", ")}.`;
}

/**
 * Run Theo on an interval in the background, without blocking the caller (the
 * proxy). Skips a tick if the previous one is still running, logs failures
 * instead of throwing, and does not keep the process alive on its own. Returns a
 * stop function. The always-on daemon uses this so `mesh install` optimises with
 * nothing to run by hand.
 */
export function startBackgroundTheo(
  opts: TheoRunOptions,
  intervalMs: number,
  onCycle?: (result: TheoCycleResult) => void,
): () => void {
  let running = false;
  const run = (): void => {
    if (running) return;
    running = true;
    void runTheoOnce(opts)
      .then((result) => { if (result !== undefined) onCycle?.(result); })
      .catch((error: unknown) => console.error(`theo cycle failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { running = false; });
  };
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  run(); // first cycle at startup
  return () => clearInterval(timer);
}

export async function runTheo(argv: string[]): Promise<void> {
  const args = parse(argv);
  if (args.listProposals || args.accept !== undefined || args.reject !== undefined || args.reconsider !== undefined) {
    runTheoDecision(args);
    return;
  }
  if (args.watchMs === undefined) {
    await runTheoOnce(args);
    return;
  }
  let stop = false;
  const onSignal = (): void => { stop = true; console.log("\nStopping Theo after this cycle…"); };
  process.on("SIGINT", onSignal);
  try {
    const ticks = await theoWatch({
      intervalMs: args.watchMs,
      ...(args.maxTicks !== undefined ? { maxTicks: args.maxTicks } : {}),
      shouldStop: () => stop,
      tick: async (iteration) => {
        console.log(`\n=== Theo cycle ${iteration + 1} · ${new Date().toISOString()} ===`);
        await runTheoOnce(args);
      },
    });
    console.log(`\nTheo ran ${ticks} cycle(s).`);
  } finally {
    process.off("SIGINT", onSignal);
  }
}
