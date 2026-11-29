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

/** Forwards every request to api.anthropic.com unchanged. Logs and stores nothing. */
export function startPassThrough(port: number): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    const upstream = https.request(
      { host: "api.anthropic.com", port: 443, method: request.method, path: request.url, headers: { ...request.headers, host: "api.anthropic.com" } },
      (reply) => { response.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(response); },
    );
    upstream.on("error", (error) => { response.writeHead(502); response.end(error.message); });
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
