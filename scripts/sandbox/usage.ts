/**
 * Reading what `claude -p --output-format json` reports: the tokens each model
 * was billed for, their cost at MESH's published prices, and whether the reply
 * is the login's usage limit rather than an answer.
 */
import { priceModel } from "../lib/claude-harness.js";
import type { ModelUsage, TokenClasses } from "./types.js";

export type ClaudeJson = Record<string, any>;

/** The result object the CLI printed, or null when it printed no JSON. */
export function parseClaudeOutput(stdout: string): ClaudeJson | null {
  const whole = stdout.trim();
  const candidates = [whole, ...whole.split("\n").reverse()];
  for (const candidate of candidates) {
    if (!candidate.trim().startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null) return parsed as ClaudeJson;
    } catch { /* try the next candidate */ }
  }
  return null;
}

export type Pricer = (modelId: string, tokens: TokenClasses) => number | null;

/** MESH's own price list, as `real-bill` prices a run. */
export const publishedPrice: Pricer = (modelId, tokens) =>
  priceModel(
    modelId,
    { fresh: tokens.input, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite5m + tokens.cacheWrite1h, output: tokens.output },
    tokens.cacheWrite1h,
  );

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/**
 * Per-model token counts of one CLI call, by class. Every count is the
 * provider's own, as the CLI reports it under `modelUsage`.
 *
 * Newer CLIs split each model's cache writes into 5m and 1h. Older ones give
 * only the call's total 1h writes; those are assigned to the models with the
 * most cache writes first, never more than a model wrote.
 */
export function stepUsage(parsed: ClaudeJson, price: Pricer = publishedPrice): Record<string, ModelUsage> {
  const models = Object.entries((parsed.modelUsage ?? {}) as Record<string, Record<string, unknown>>);
  let unassigned1h = count(parsed.usage?.cache_creation?.ephemeral_1h_input_tokens);
  const byWrites = [...models].sort((left, right) => count(right[1].cacheCreationInputTokens) - count(left[1].cacheCreationInputTokens));
  const usage: Record<string, ModelUsage> = {};
  for (const [id, raw] of byWrites) {
    const written = count(raw.cacheCreationInputTokens);
    let write1h: number;
    if (raw.cacheCreationEphemeral1hInputTokens !== undefined || raw.cacheCreationEphemeral5mInputTokens !== undefined) {
      write1h = Math.min(count(raw.cacheCreationEphemeral1hInputTokens), written);
    } else {
      write1h = Math.min(unassigned1h, written);
      unassigned1h -= write1h;
    }
    const tokens: TokenClasses = {
      input: count(raw.inputTokens),
      output: count(raw.outputTokens),
      cacheRead: count(raw.cacheReadInputTokens),
      cacheWrite5m: written - write1h,
      cacheWrite1h: write1h,
    };
    usage[id] = { ...tokens, usd: price(id, tokens) };
  }
  // Keep the CLI's own order of models in the record.
  return Object.fromEntries(models.map(([id]) => [id, usage[id]!]));
}

/** Add one step's usage into a run's total. A model unpriced in any step stays unpriced. */
export function addUsage(total: Record<string, ModelUsage>, step: Record<string, ModelUsage>): void {
  for (const [id, more] of Object.entries(step)) {
    const have = total[id];
    if (have === undefined) { total[id] = { ...more }; continue; }
    total[id] = {
      input: have.input + more.input,
      output: have.output + more.output,
      cacheRead: have.cacheRead + more.cacheRead,
      cacheWrite5m: have.cacheWrite5m + more.cacheWrite5m,
      cacheWrite1h: have.cacheWrite1h + more.cacheWrite1h,
      usd: have.usd === null || more.usd === null ? null : have.usd + more.usd,
    };
  }
}

/** The run's cost: the sum over models, or null when any model is unpriced or none was billed. */
export function totalCost(usage: Record<string, ModelUsage>): number | null {
  const models = Object.values(usage);
  if (models.length === 0) return null;
  let sum = 0;
  for (const model of models) {
    if (model.usd === null) return null;
    sum += model.usd;
  }
  return sum;
}

/**
 * The login's usage-limit message, if that is what the CLI returned. It comes
 * back as an error result with HTTP status 429 and text such as
 * "You've hit your session limit · resets 1am (Europe/London)".
 */
export function detectLimit(parsed: ClaudeJson | null): string | null {
  if (parsed === null || parsed.is_error !== true) return null;
  const text = typeof parsed.result === "string" ? parsed.result : "";
  if (parsed.api_error_status === 429) return text !== "" ? text : "The provider answered 429 (usage limit).";
  return /\b(hit|reached)\s+your\b.{0,40}\blimit\b/i.test(text) ? text : null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

type WallClock = { year: number; month: number; day: number; hour: number; minute: number };

function wallClock(at: Date, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(at);
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? "0");
  return { year: read("year"), month: read("month"), day: read("day"), hour: read("hour"), minute: read("minute") };
}

/** The instant at which a zone's clocks show the given wall-clock time. */
function instantOf(wall: WallClock, timeZone: string): Date {
  const asUtc = (clock: WallClock): number => Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute);
  const wanted = asUtc(wall);
  let guess = wanted;
  // Two passes settle the zone's offset, including across a clock change.
  for (let pass = 0; pass < 2; pass += 1) guess += wanted - asUtc(wallClock(new Date(guess), timeZone));
  return new Date(guess);
}

/**
 * When a usage-limit message says the limit lifts, or null if it does not say
 * in a form this understands. Handles "resets 1am (Europe/London)",
 * "resets 1:30pm", "resets 13:00 (UTC)" and "resets Dec 3, 9am (Europe/London)".
 * A time with no date means its next occurrence; no zone means this machine's.
 */
export function parseReset(message: string, now: Date): Date | null {
  const match = /\bresets?\s+(?:at\s+|on\s+)?(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(message);
  if (match === null) return null;
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = match;
  let hour = Number(hourText);
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  } else if (minuteText === undefined) {
    return null; // a bare number is not a time of day
  }
  if (hour > 23 || minute > 59) return null;

  const timeZone = zoneText?.trim() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  let today: WallClock;
  try { today = wallClock(now, timeZone); } catch { return null; }

  let reset: Date;
  if (monthName !== undefined && dayText !== undefined) {
    const month = MONTHS.indexOf(monthName.toLowerCase()) + 1;
    const day = Number(dayText);
    if (month === 0 || day < 1 || day > 31) return null;
    reset = instantOf({ year: today.year, month, day, hour, minute }, timeZone);
    if (reset.getTime() <= now.getTime()) reset = instantOf({ year: today.year + 1, month, day, hour, minute }, timeZone);
  } else {
    reset = instantOf({ ...today, hour, minute }, timeZone);
    if (reset.getTime() <= now.getTime()) {
      // Tomorrow's date in that zone. Date.UTC normalises a day past the month's end.
      const next = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
      reset = instantOf({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour, minute }, timeZone);
    }
  }
  // A limit never lifts further out than a week; anything else is a misreading.
  const ahead = reset.getTime() - now.getTime();
  return ahead > 0 && ahead <= 8 * 24 * 60 * 60 * 1000 ? reset : null;
}

export const THIRTY_MINUTES_MS = 30 * 60 * 1000;

/**
 * How long to wait after a usage limit: until the stated reset plus a minute,
 * or thirty minutes when the message gives no time. Never less than five
 * minutes, so a reset that is "now" cannot become a tight loop.
 */
export function limitWaitMs(message: string, now: Date): { waitMs: number; resetsAt: Date | null } {
  const resetsAt = parseReset(message, now);
  if (resetsAt === null) return { waitMs: THIRTY_MINUTES_MS, resetsAt: null };
  return { waitMs: Math.max(resetsAt.getTime() - now.getTime() + 60_000, 5 * 60 * 1000), resetsAt };
}
