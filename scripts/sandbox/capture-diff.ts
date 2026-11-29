/**
 * `corepack pnpm sandbox:capture-diff <dir> [A B]` — compare the sessions in a
 * capture folder (written by `sandbox --capture <dir>`).
 *
 * With no numbers it lists the sessions and compares each with the one before
 * it on the same hop. With two numbers from that list it compares those two.
 * A comparison walks both sessions request by request and unit by unit in the
 * order the provider's cache reads them (tools, system blocks, messages), and
 * stops at the first unit that differs: everything after that point is a cache
 * miss, whatever else matches.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BILLING_HEADER, type CaptureEntry, type RequestDigest, type UnitDigest } from "./capture.js";

export type Session = { number: number; label: string; id: string; requests: CaptureEntry[] };

export function readSessions(dir: string): Session[] {
  const index = join(dir, "index.jsonl");
  if (!existsSync(index)) throw new Error(`No capture found in ${dir} (no index.jsonl). Run the sandbox with --capture ${dir} first.`);
  const sessions: Session[] = [];
  for (const line of readFileSync(index, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const entry = JSON.parse(line) as CaptureEntry;
    if (entry.digest === null) continue;
    const id = entry.session ?? `no-session-${entry.seq}`;
    let session = sessions.find((candidate) => candidate.label === entry.label && candidate.id === id);
    if (session === undefined) {
      session = { number: sessions.length + 1, label: entry.label, id, requests: [] };
      sessions.push(session);
    }
    session.requests.push(entry);
  }
  return sessions;
}

type Unit = { where: string; digest: UnitDigest | null };

/**
 * A request's units in cache order: tools, then system blocks, then every
 * block of every message. Claude Code's billing-header line is left out: the
 * provider does not count it (see BILLING_HEADER).
 */
export function unitsOf(digest: RequestDigest): Unit[] {
  const units: Unit[] = [];
  digest.tools.each.forEach((tool, index) => units.push({ where: `tool ${index + 1} (${tool.name})`, digest: tool }));
  digest.system.forEach((block, index) => { if (block.kind !== BILLING_HEADER) units.push({ where: `system block ${index + 1}`, digest: block }); });
  digest.messages.forEach((message, m) => message.blocks.forEach((block, b) => units.push({ where: `message ${m + 1} (${message.role}) block ${b + 1}`, digest: block })));
  return units;
}

export type Difference = {
  request: number;
  where: string;
  /** "changed": both have a unit here and it differs. "only-a"/"only-b": one side has an extra unit here. */
  kind: "changed" | "only-a" | "only-b";
  chars: { a: number | null; b: number | null };
  /** The first cache mark at or after the difference, in the side that has it: what can no longer be read. */
  nextMark: string | null;
  /** How many marks come before the difference: prefixes that can still be shared. */
  marksBefore: number;
  text: { a: string | null; b: string | null };
};

const textOf = (dir: string, entry: CaptureEntry, where: string): string | null => {
  try {
    const body = (JSON.parse(readFileSync(join(dir, entry.file), "utf8")) as { body: Record<string, any> }).body;
    const tool = /^tool (\d+)/.exec(where);
    if (tool !== null) return JSON.stringify(body.tools?.[Number(tool[1]) - 1] ?? null);
    const system = /^system block (\d+)/.exec(where);
    if (system !== null) {
      const block = Array.isArray(body.system) ? body.system[Number(system[1]) - 1] : body.system;
      return typeof block === "string" ? block : block?.text ?? JSON.stringify(block ?? null);
    }
    const message = /^message (\d+) \(\w+\) block (\d+)/.exec(where);
    if (message !== null) {
      const content = body.messages?.[Number(message[1]) - 1]?.content;
      const block = typeof content === "string" ? content : content?.[Number(message[2]) - 1];
      return typeof block === "string" ? block : block?.text ?? JSON.stringify(block ?? null);
    }
  } catch { /* the file is gone or unreadable */ }
  return null;
};

/**
 * The first point at which two sessions' requests part, or null when every
 * request matches unit for unit. Cache marks are ignored when matching text
 * (a mark moves as a conversation grows without the text changing), so units
 * are aligned on their hash only when both carry or both lack a mark; a
 * unit that differs only by its mark is reported as "changed" with equal sizes.
 */
export function firstDifference(dir: string, a: Session, b: Session): Difference | null {
  const count = Math.max(a.requests.length, b.requests.length);
  for (let request = 0; request < count; request += 1) {
    const left = a.requests[request];
    const right = b.requests[request];
    if (left === undefined || right === undefined) {
      return { request: request + 1, where: "the request itself", kind: left === undefined ? "only-b" : "only-a", chars: { a: null, b: null }, nextMark: null, marksBefore: 0, text: { a: null, b: null } };
    }
    const ua = unitsOf(left.digest!);
    const ub = unitsOf(right.digest!);
    for (let index = 0; index < Math.max(ua.length, ub.length); index += 1) {
      const x = ua[index];
      const y = ub[index];
      if (x !== undefined && y !== undefined && x.digest!.hash === y.digest!.hash) continue;
      // One side has an extra unit here if dropping it lines the rest up again.
      const extraInA = x !== undefined && ua[index + 1]?.digest!.hash === y?.digest!.hash;
      const extraInB = y !== undefined && ub[index + 1]?.digest!.hash === x?.digest!.hash;
      const kind: Difference["kind"] = extraInA && !extraInB ? "only-a" : extraInB && !extraInA ? "only-b" : x === undefined ? "only-b" : y === undefined ? "only-a" : "changed";
      const side = kind === "only-b" ? ub : ua;
      const nextMark = side.slice(index).find((unit) => unit.digest!.cacheControl !== null)?.where ?? null;
      return {
        request: request + 1,
        where: (kind === "only-b" ? y : x)!.where,
        kind,
        chars: { a: kind === "only-b" ? null : x?.digest!.chars ?? null, b: kind === "only-a" ? null : y?.digest!.chars ?? null },
        nextMark,
        marksBefore: side.slice(0, index).filter((unit) => unit.digest!.cacheControl !== null).length,
        text: {
          a: kind === "only-b" || x === undefined ? null : textOf(dir, left, x.where),
          b: kind === "only-a" || y === undefined ? null : textOf(dir, right, y.where),
        },
      };
    }
  }
  return null;
}

const roughTokens = (chars: number | null): string => (chars === null ? "" : `, about ${Math.round(chars / 4)} tokens`);
const quote = (text: string | null): string => (text === null ? "(not readable)" : JSON.stringify(text.length > 400 ? `${text.slice(0, 400)}…` : text));

export function describe(a: Session, b: Session, difference: Difference | null): string[] {
  const head = `session ${a.number} against session ${b.number} (${a.label})`;
  if (difference === null) return [`${head}: identical, ${a.requests.length} request${a.requests.length === 1 ? "" : "s"}. A warm cache can be read in full.`];
  const lines = [`${head}: they part at request ${difference.request}, ${difference.where}.`];
  if (difference.kind === "only-a" || difference.kind === "only-b") {
    const which = difference.kind === "only-a" ? a.number : b.number;
    const chars = difference.kind === "only-a" ? difference.chars.a : difference.chars.b;
    lines.push(`  Session ${which} has a block here that the other does not (${chars} characters${roughTokens(chars)}):`);
    lines.push(`    ${quote(difference.kind === "only-a" ? difference.text.a : difference.text.b)}`);
  } else {
    lines.push(`  The block differs (${difference.chars.a} against ${difference.chars.b} characters).`);
    lines.push(`    session ${a.number}: ${quote(difference.text.a)}`);
    lines.push(`    session ${b.number}: ${quote(difference.text.b)}`);
  }
  lines.push(
    difference.nextMark !== null
      ? `  It sits before the cache mark on ${difference.nextMark}, with ${difference.marksBefore} mark${difference.marksBefore === 1 ? "" : "s"} ahead of it: ` +
        (difference.marksBefore === 0
          ? "nothing can be read from the other session's cache; the whole request is written again."
          : `only what ${difference.marksBefore === 1 ? "that mark covers" : "those marks cover"} can be read from the other session's cache; everything from here on is written again.`)
      : "  No cache mark follows it in this request, so it does not change what is read from the cache here.",
  );
  return lines;
}

export function captureDiff(dir: string, pick?: [number, number]): string {
  const sessions = readSessions(dir);
  const lines = [`${sessions.length} session${sessions.length === 1 ? "" : "s"} in ${dir}`, ""];
  for (const session of sessions) {
    const usage = session.requests.map((entry) => (entry.usage === null ? "?" : `${entry.usage.cacheRead}r/${entry.usage.cacheWrite}w`)).join(" ");
    lines.push(`  ${String(session.number).padStart(3)}  ${session.label.padEnd(14)} ${session.id.slice(0, 8)}  ${session.requests.length} request${session.requests.length === 1 ? " " : "s"}  cache read/write per request: ${usage}`);
  }
  lines.push("");
  if (pick !== undefined) {
    const [a, b] = pick.map((number) => sessions.find((session) => session.number === number));
    if (a === undefined || b === undefined) throw new Error(`Sessions are numbered 1 to ${sessions.length}.`);
    lines.push(...describe(a, b, firstDifference(dir, a, b)));
  } else {
    for (const session of sessions) {
      const before = sessions.filter((candidate) => candidate.label === session.label && candidate.number < session.number).pop();
      if (before !== undefined) lines.push(...describe(before, session, firstDifference(dir, before, session)));
    }
  }
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [dir, a, b] = process.argv.slice(2);
    if (dir === undefined || dir === "--help") {
      console.log("Usage: corepack pnpm sandbox:capture-diff <dir> [A B]\n\n  <dir>   a folder written by `sandbox --capture <dir>`\n  A B     two session numbers from the list, to compare those two\n");
    } else {
      process.stdout.write(captureDiff(dir, a !== undefined && b !== undefined ? [Number(a), Number(b)] : undefined));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
