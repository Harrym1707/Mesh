/**
 * The machinery `real-bill` and the sandbox loop share for driving headless
 * Claude Code against the provider, a plain pass-through, and MESH.
 *
 * Nothing here touches ~/.claude/settings.json: the proxy address only ever
 * goes into a child's environment, and `settingsHash` is how a caller proves
 * the file was left alone.
 */
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { publishedModelPrices } from "../../packages/core/src/model-prices.js";
import { priceUsage, resolveModelId } from "../../packages/core/src/price-catalogue.js";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SETTINGS = join(homedir(), ".claude", "settings.json");

export const settingsHash = (): string =>
  existsSync(SETTINGS) ? createHash("sha256").update(readFileSync(SETTINGS)).digest("hex") : "absent";

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });
}

/** A clean environment: nothing inherited that could change what Claude Code sends. */
export function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const keep = ["HOME", "PATH", "USER", "LOGNAME", "TMPDIR"];
  const env: Record<string, string> = { SHELL: "/bin/sh", TERM: "dumb", LANG: "en_US.UTF-8" };
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  return { ...env, ...extra };
}

export type ModelTokens = { fresh: number; cacheRead: number; cacheWrite: number; output: number; usd: number | null };

/**
 * Dollars for one model's provider-reported token counts at MESH's published
 * price list, or null when the list has no price for the model. `cacheWrite`
 * is the total written; `write1h` is the share of it written with the 1h TTL.
 */
export function priceModel(id: string, tokens: Omit<ModelTokens, "usd">, write1h: number): number | null {
  const resolved = resolveModelId(publishedModelPrices, "anthropic", id);
  if (resolved.status === "unresolved") return null;
  const priced = priceUsage(
    publishedModelPrices,
    { provider: "anthropic", model: resolved.model, at: new Date().toISOString().slice(0, 10), mode: "standard" },
    {
      inputTokens: tokens.fresh + tokens.cacheRead + tokens.cacheWrite,
      outputTokens: tokens.output,
      cachedInputTokens: tokens.cacheRead,
      cacheWriteInputTokens: tokens.cacheWrite,
      cacheWrite1hInputTokens: Math.min(write1h, tokens.cacheWrite),
    },
  );
  return priced.status === "priced" ? priced.costUsd : null;
}

/** One request and its answer, as the pass-through saw them. Only built when someone asks for it. */
export type Exchange = {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  status: number;
  responseHeaders: http.IncomingHttpHeaders;
  /** The answer as it came (possibly compressed), up to `RESPONSE_KEEP_BYTES`. */
  response: Buffer;
};

export type PassThroughOptions = {
  /** Where to forward. Default: https://api.anthropic.com. Tests point this at a local fake. */
  upstream?: { protocol: "http:" | "https:"; host: string; port: number };
  /**
   * Opt-in: called after each exchange with a copy of what passed through.
   * The bytes forwarded are the same with or without it.
   */
  onExchange?: (exchange: Exchange) => void;
};

const RESPONSE_KEEP_BYTES = 4 * 1024 * 1024;

/**
 * Forwards every request to api.anthropic.com unchanged. Logs and stores
 * nothing unless the caller passes `onExchange`.
 */
export function startPassThrough(port: number, options: PassThroughOptions = {}): Promise<http.Server> {
  const target = options.upstream ?? { protocol: "https:" as const, host: "api.anthropic.com", port: 443 };
  const send = target.protocol === "https:" ? https.request : http.request;
  const server = http.createServer((request, response) => {
    const watch = options.onExchange;
    const sent: Buffer[] = [];
    const got: Buffer[] = [];
    let kept = 0;
    const upstream = send(
      { host: target.host, port: target.port, method: request.method, path: request.url, headers: { ...request.headers, host: target.host } },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        if (watch !== undefined) {
          reply.on("data", (chunk: Buffer) => { if (kept < RESPONSE_KEEP_BYTES) { got.push(chunk); kept += chunk.length; } });
          reply.on("end", () => {
            try {
              watch({
                method: request.method ?? "GET", url: request.url ?? "", headers: request.headers,
                body: Buffer.concat(sent), status: reply.statusCode ?? 502, responseHeaders: reply.headers, response: Buffer.concat(got),
              });
            } catch { /* a capture that fails must never break the request */ }
          });
        }
        // A reply that stops part-way never ends the pipe: without this the
        // client waits on a response that will not finish.
        reply.on("error", () => { response.destroy(); });
        reply.on("close", () => { if (!reply.complete) response.destroy(); });
        reply.pipe(response);
      },
    );
    upstream.on("error", (error) => {
      // The provider's connection can fail after its reply has started. The
      // headers are gone by then and cannot be sent again: cut the client's
      // connection so it sees the failure. Writing headers twice throws, and
      // that took a whole sandbox run down with it (2026-12-02).
      if (response.headersSent) response.destroy(error);
      else { response.writeHead(502); response.end(error.message); }
    });
    if (watch !== undefined) request.on("data", (chunk: Buffer) => { sent.push(chunk); });
    request.pipe(upstream);
  });
  return new Promise((done) => server.listen(port, "127.0.0.1", () => done(server)));
}

export async function waitForHealth(port: number, attempts = 60): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const up = await new Promise<boolean>((done) => {
      const request = http.get({ host: "127.0.0.1", port, path: "/mesh/health", timeout: 1000 }, (reply) => {
        reply.resume();
        done(reply.statusCode === 200);
      });
      request.on("error", () => done(false));
      request.on("timeout", () => { request.destroy(); done(false); });
    });
    if (up) return true;
    if (attempt + 1 < attempts) await new Promise((done) => setTimeout(done, 500));
  }
  return false;
}

export function stopGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  // Started detached, so the pid is its own process group: this reaches the
  // launcher and the runtime it spawned, and nothing this script did not start.
  try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
}
