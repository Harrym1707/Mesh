/**
 * Opt-in capture of what Claude Code sends, for diagnosing the prompt cache.
 *
 * The provider caches a request by its exact prefix: tools, then system, then
 * messages, up to each `cache_control` mark. One changed byte before a mark
 * makes everything after it a miss. To see why two sessions of the same task
 * do or do not share a cache, each request through the pass-through is saved
 * with a hash of every unit that can sit before a mark (each system block, the
 * tools, each tool, each message, each content block), so two sessions can be
 * compared unit by unit.
 *
 * What is written is for the owner's eyes on the owner's machine, and still
 * redacted: credential-bearing headers are replaced, as are the account's
 * email address, the user id and the home folder path. Hashes are taken before
 * redaction, so they still say whether the real bytes matched.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import type { Exchange } from "../lib/claude-harness.js";

const short = (value: unknown): string => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value) ?? "").digest("hex").slice(0, 12);

/** Headers that carry, or might carry, a credential. Their values are never written. */
const SECRET_HEADER = /authorization|api-key|apikey|cookie|token|secret|credential|signature/i;

export function redactHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name] = SECRET_HEADER.test(name) ? "[redacted]" : Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export type Redaction = { home?: string; user?: string };

/** Replace email addresses, the home folder and the login name in a piece of text. */
export function redactText(text: string, who: Redaction = { home: homedir(), user: userInfo().username }): string {
  let out = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
  if (who.home !== undefined && who.home.length > 1) out = out.split(who.home).join("[home]");
  if (who.user !== undefined && who.user.length > 2) out = out.split(who.user).join("[user]");
  return out;
}

/** The same value with every string in it redacted, and the provider user id removed. */
export function redactBody(value: unknown, who?: Redaction): unknown {
  if (typeof value === "string") return redactText(value, who);
  if (Array.isArray(value)) return value.map((item) => redactBody(item, who));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = key === "user_id" ? "[redacted]" : redactBody(item, who);
    return out;
  }
  return value;
}

export type UnitDigest = {
  /** Hash of the unit exactly as sent. */
  hash: string;
  chars: number;
  /** The unit carries a cache mark: the prefix up to and including it is what gets cached. */
  cacheControl: string | null;
  kind?: string;
};

export type RequestDigest = {
  model: string | null;
  system: UnitDigest[];
  tools: { hash: string; count: number; chars: number; each: Array<UnitDigest & { name: string }> };
  messages: Array<{ role: string; hash: string; chars: number; blocks: UnitDigest[] }>;
  /** Hash of everything else in the body except metadata (max_tokens, thinking, and so on). */
  rest: string;
};

const mark = (unit: unknown): string | null => {
  const control = (unit as { cache_control?: { type?: string; ttl?: string; scope?: string } } | null)?.cache_control;
  if (control === undefined || control === null) return null;
  return [control.type ?? "ephemeral", control.ttl, control.scope].filter((part) => part !== undefined).join(":");
};

/**
 * Claude Code opens the system prompt with a line of its own bookkeeping,
 * "x-anthropic-billing-header: cc_version=…", whose last three characters
 * change with the prompt. Sessions that differ only in that line do read each
 * other's cache (the batch task's five sessions each carry a different one and
 * all read one cached system prompt), so the provider does not count it. It is
 * labelled, so a comparison can step over it.
 */
export const BILLING_HEADER = "billing-header";
const isBillingHeader = (value: unknown): boolean => {
  const text = typeof value === "string" ? value : (value as { text?: unknown } | null)?.text;
  return typeof text === "string" && text.startsWith("x-anthropic-billing-header:");
};

const unit = (value: unknown): UnitDigest => {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  const kind = isBillingHeader(value) ? BILLING_HEADER : typeof value === "object" && value !== null ? (value as { type?: string }).type : "text";
  return { hash: short(text), chars: text.length, cacheControl: mark(value), ...(kind !== undefined ? { kind } : {}) };
};

/** Hash every unit of a Messages API request body that can sit before a cache mark. */
export function digestRequest(body: Record<string, unknown>): RequestDigest {
  const system = typeof body.system === "string" ? [body.system] : Array.isArray(body.system) ? body.system : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const { system: _system, tools: _tools, messages: _messages, metadata: _metadata, ...rest } = body;
  return {
    model: typeof body.model === "string" ? body.model : null,
    system: system.map(unit),
    tools: {
      hash: short(tools), count: tools.length, chars: (JSON.stringify(tools) ?? "").length,
      each: tools.map((tool) => ({ name: String((tool as { name?: unknown }).name ?? "?"), ...unit(tool) })),
    },
    messages: messages.map((message) => {
      const content = (message as { content?: unknown }).content;
      const blocks = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
      return { role: String((message as { role?: unknown }).role ?? "?"), hash: short(message), chars: (JSON.stringify(message) ?? "").length, blocks: blocks.map(unit) };
    }),
    rest: short(rest),
  };
}

export type UsageSeen = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** The usage the provider reported, from a JSON answer or from a stream's events. */
export function usageFromResponse(response: string): UsageSeen | null {
  const seen: UsageSeen = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let found = false;
  const take = (usage: Record<string, unknown> | undefined): void => {
    if (usage === undefined || usage === null) return;
    found = true;
    const number = (key: string): number | undefined => (typeof usage[key] === "number" ? (usage[key] as number) : undefined);
    seen.input = number("input_tokens") ?? seen.input;
    seen.output = number("output_tokens") ?? seen.output;
    seen.cacheRead = number("cache_read_input_tokens") ?? seen.cacheRead;
    seen.cacheWrite = number("cache_creation_input_tokens") ?? seen.cacheWrite;
  };
  const text = response.trim();
  if (text.startsWith("{")) {
    try { take((JSON.parse(text) as { usage?: Record<string, unknown> }).usage); } catch { /* not JSON after all */ }
    return found ? seen : null;
  }
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const event = JSON.parse(line.slice(5)) as { type?: string; message?: { usage?: Record<string, unknown> }; usage?: Record<string, unknown> };
      if (event.type === "message_start") take(event.message?.usage);
      if (event.type === "message_delta") take(event.usage);
    } catch { /* a partial line at the cut-off */ }
  }
  return found ? seen : null;
}

/** The answer as text, whatever compression it came in. Empty when it cannot be read. */
export function responseText(response: Buffer, encoding: string | undefined): string {
  const partial = { finishFlush: zlib.constants.Z_SYNC_FLUSH }; // the capture may have been cut off at the size cap
  try {
    if (encoding === undefined || encoding === "identity") return response.toString("utf8");
    if (encoding === "gzip") return zlib.gunzipSync(response, partial).toString("utf8");
    if (encoding === "deflate") return zlib.inflateSync(response, partial).toString("utf8");
    if (encoding === "br") return zlib.brotliDecompressSync(response, { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH }).toString("utf8");
    const zstd = (zlib as unknown as { zstdDecompressSync?: (data: Buffer) => Buffer }).zstdDecompressSync;
    if (encoding === "zstd" && zstd !== undefined) return zstd(response).toString("utf8");
  } catch { /* fall through */ }
  return "";
}

export type CaptureEntry = {
  seq: number;
  at: string;
  /** Which hop this was: "passthrough", or "mesh-upstream" for what MESH sent on. */
  label: string;
  session: string | null;
  method: string;
  path: string;
  status: number;
  digest: RequestDigest | null;
  usage: UsageSeen | null;
  /** The file holding the redacted request. */
  file: string;
};

/**
 * A recorder for one hop. Each model request becomes `<dir>/<label>-<seq>.json`
 * (redacted headers and body, digest, usage) and one line in `<dir>/index.jsonl`.
 * Requests that are not model calls (health checks, token counts) are skipped.
 */
export function captureTo(dir: string, label: string, who?: Redaction): (exchange: Exchange) => void {
  mkdirSync(dir, { recursive: true });
  let seq = 0;
  return (exchange) => {
    if (exchange.method !== "POST" || !/^\/v1\/messages(\?|$)/.test(exchange.url)) return;
    let body: Record<string, unknown>;
    try { body = JSON.parse(exchange.body.toString("utf8")) as Record<string, unknown>; } catch { return; }
    seq += 1;
    const session = exchange.headers["x-claude-code-session-id"];
    const file = `${label}-${String(seq).padStart(4, "0")}.json`;
    const entry: CaptureEntry = {
      seq, at: new Date().toISOString(), label,
      session: typeof session === "string" ? session : null,
      method: exchange.method, path: exchange.url, status: exchange.status,
      digest: digestRequest(body),
      usage: usageFromResponse(responseText(exchange.response, [exchange.responseHeaders["content-encoding"]].flat()[0])),
      file,
    };
    writeFileSync(join(dir, file), `${JSON.stringify({ ...entry, headers: redactHeaders(exchange.headers), body: redactBody(body, who) }, null, 1)}\n`, { mode: 0o600 });
    appendFileSync(join(dir, "index.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  };
}
