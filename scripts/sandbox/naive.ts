/**
 * A stand-in for an agent built without prompt caching.
 *
 * Claude Code marks its own requests for caching, so on the sandbox's traffic
 * a cache lever has nothing to add. Many agents built straight on the API do
 * not: they send the same long prefix every turn and pay full input price for
 * it. With `--naive-agent` a small proxy of ours sits between Claude Code and
 * every path and takes the client's cache marks (`cache_control`) out of each
 * model call, so each path sees the request such an agent would send. What a
 * path then adds, such as MESH placing cache marks of its own, is the path's
 * doing and shows in the bill.
 *
 * It changes nothing else: same headers, same body otherwise, the response
 * piped back as it comes.
 */
import http from "node:http";

/** A request body with every `cache_control` taken out, and how many there were. */
export function stripCacheMarks(body: unknown): { body: unknown; removed: number } {
  let removed = 0;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== "object" || node === null) return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === "cache_control") { removed += 1; continue; }
      out[key] = walk(value);
    }
    return out;
  };
  const record = typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : null;
  if (record === null) return { body, removed: 0 };
  // Only where the API reads cache marks: the top level, the system blocks, the tools and the messages.
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "cache_control") { removed += 1; continue; }
    out[key] = key === "system" || key === "tools" || key === "messages" ? walk(value) : value;
  }
  return { body: out, removed };
}

export type NaiveFront = { url: string; stats: { requests: number; marksRemoved: number }; stop(): void };

/**
 * Start the proxy on `port`. `target` is asked on every request, so a path
 * whose proxy was restarted on another port is still reached.
 */
export function startNaiveFront(port: number, target: () => string): Promise<NaiveFront> {
  const stats = { requests: 0, marksRemoved: 0 };
  const server = http.createServer((request, response) => {
    const to = new URL(target());
    const forward = (headers: http.OutgoingHttpHeaders, body: Buffer | null): void => {
      const upstream = http.request(
        { host: to.hostname, port: Number(to.port), method: request.method, path: request.url, headers: { ...headers, host: to.host } },
        (reply) => { response.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(response); },
      );
      upstream.on("error", (error) => {
        if (response.headersSent) { response.end(); return; }
        // 4xx, never 5xx: Claude Code retries a 5xx for minutes.
        const text = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `sandbox: the path's proxy could not be reached: ${error.message}` } });
        response.writeHead(400, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
        response.end(text);
      });
      if (body === null) request.pipe(upstream); else upstream.end(body);
    };
    if (request.method !== "POST" || !/^\/v1\/messages(\?|$)/.test(request.url ?? "")) { forward(request.headers, null); return; }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      let out = raw;
      try {
        const stripped = stripCacheMarks(JSON.parse(raw.toString("utf8")));
        stats.requests += 1;
        stats.marksRemoved += stripped.removed;
        out = Buffer.from(JSON.stringify(stripped.body));
      } catch { /* not JSON: sent on as it came */ }
      const headers: http.OutgoingHttpHeaders = { ...request.headers, "content-length": out.length };
      delete headers["transfer-encoding"];
      forward(headers, out);
    });
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => done({
      url: `http://127.0.0.1:${port}`, stats,
      stop: () => { server.close(); server.closeAllConnections(); },
    }));
  });
}
