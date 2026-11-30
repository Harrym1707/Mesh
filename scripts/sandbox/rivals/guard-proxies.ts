/**
 * The proxies of ours that stand between a rival and the owner's login.
 *
 * Two shapes, for the two ways a third-party tool can sit in the request path:
 *
 *   A body transformer (a library, or anything driven as body in, body out)
 *   never sees a request at all. Claude Code talks to `startTransformProxy`,
 *   which holds the request, hands only the JSON body to the rival's child
 *   process over a pipe, and makes the upstream call itself with the original
 *   headers. The child gets no header, and (see isolation.ts) no network.
 *
 *   A tool that only works as a proxy is sandwiched. Claude Code talks to our
 *   front proxy, which swaps every credential-bearing header for a one-request
 *   ticket; the rival forwards to our back proxy, which swaps the ticket back
 *   for the real headers and calls the provider. The rival holds a ticket that
 *   is worthless anywhere else, and the back proxy honours it only for the
 *   request it was issued for.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { connect } from "node:net";
import { createInterface } from "node:readline";

export type Upstream = { protocol: "http:" | "https:"; host: string; port: number };
export const PROVIDER: Upstream = { protocol: "https:", host: "api.anthropic.com", port: 443 };

/** Headers that carry, or might carry, a credential. */
const SECRET_HEADER = /authorization|api-key|apikey|cookie|token|secret|credential|signature/i;
export const isSecretHeader = (name: string): boolean => SECRET_HEADER.test(name);

const isModelCall = (method: string | undefined, url: string | undefined): boolean =>
  method === "POST" && /^\/v1\/messages(\?|$)/.test(url ?? "");

function refuse(response: http.ServerResponse, status: number, message: string): void {
  // 4xx, never 5xx: Claude Code retries a 5xx for minutes, and this will not get better.
  const body = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `sandbox: ${message}` } });
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  response.end(body);
}

function send(
  target: Upstream, method: string | undefined, path: string | undefined, headers: http.OutgoingHttpHeaders,
  body: Buffer | http.IncomingMessage, response: http.ServerResponse,
): void {
  const request = (target.protocol === "https:" ? https.request : http.request)(
    { host: target.host, port: target.port, method, path, headers: { ...headers, host: target.host } },
    (reply) => { response.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(response); },
  );
  request.on("error", (error) => { if (!response.headersSent) refuse(response, 400, `could not reach the next hop: ${error.message}`); else response.end(); });
  if (Buffer.isBuffer(body)) request.end(body);
  else body.pipe(request);
}

const readAll = (request: http.IncomingMessage): Promise<Buffer> => new Promise((done, fail) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => done(Buffer.concat(chunks)));
  request.on("error", fail);
});

const listen = (server: http.Server, port: number): Promise<http.Server> =>
  new Promise((done, fail) => { server.once("error", fail); server.listen(port, "127.0.0.1", () => done(server)); });

// ------------------------------------------------------------ transformer

/** The parts of a request a transformer may change. Left out of its answer: unchanged. Null: removed. */
export const TRANSFORMABLE = ["messages", "system", "tools"] as const;

export type ChildSpec = { command: string; args: string[]; env: Record<string, string>; cwd: string };

/**
 * A rival's body transformer, as a long-lived child process speaking one JSON
 * object a line: `{ id, body }` in, `{ id, body }` or `{ id, error }` out.
 * The only thing ever written to it is a request body, and only `messages`,
 * `system` and `tools` are taken from its answer.
 */
export class Transformer {
  private child: ChildProcess | null = null;
  private next = 1;
  private readonly waiting = new Map<number, { done(body: Record<string, unknown>): void; fail(error: Error): void; timer: NodeJS.Timeout }>();
  private stderrTail = "";
  private dead: string | null = null;

  constructor(private readonly spec: ChildSpec, private readonly live: Set<ChildProcess>, private readonly timeoutMs = 60_000) {}

  /** Start the child and check it answers, by sending an empty body through it. */
  async start(): Promise<void> {
    const child = spawn(this.spec.command, this.spec.args, { cwd: this.spec.cwd, env: this.spec.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    this.child = child;
    this.live.add(child);
    const gone = (why: string): void => {
      this.live.delete(child);
      this.dead = `${why}${this.stderrTail !== "" ? `: ${this.stderrTail.trim().slice(-300)}` : ""}`;
      for (const [, entry] of this.waiting) { clearTimeout(entry.timer); entry.fail(new Error(this.dead)); }
      this.waiting.clear();
    };
    child.on("error", (error) => gone(`could not be started (${error.message})`));
    child.on("exit", (code, signal) => gone(`exited (${signal ?? code})`));
    child.stdin!.on("error", () => { /* reported by exit */ });
    child.stderr!.on("data", (chunk: Buffer) => { this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2000); });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      let reply: { id?: number | null; body?: Record<string, unknown>; error?: string };
      try { reply = JSON.parse(line) as typeof reply; } catch { return; }
      const entry = typeof reply.id === "number" ? this.waiting.get(reply.id) : undefined;
      if (entry === undefined) return;
      this.waiting.delete(reply.id as number);
      clearTimeout(entry.timer);
      if (typeof reply.body === "object" && reply.body !== null) entry.done(reply.body);
      else entry.fail(new Error(reply.error ?? "the transformer returned no body"));
    });
    await this.transform({ model: "probe", max_tokens: 1, messages: [] });
  }

  transform(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((done, fail) => {
      if (this.dead !== null || this.child === null) { fail(new Error(this.dead ?? "the transformer is not running")); return; }
      const id = this.next++;
      const timer = setTimeout(() => { this.waiting.delete(id); fail(new Error(`no answer in ${Math.round(this.timeoutMs / 1000)}s`)); }, this.timeoutMs);
      this.waiting.set(id, { done, fail, timer });
      this.child.stdin!.write(`${JSON.stringify({ id, body })}\n`);
    });
  }

  stop(): void {
    const child = this.child;
    if (child === null || child.pid === undefined) return;
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* already gone */ } }
    this.live.delete(child);
  }
}

/**
 * The proxy Claude Code talks to on a body-transformer path. Model calls have
 * their body passed through the transformer; everything else is forwarded as
 * it came. The request's headers never leave this process except to the provider.
 */
export function startTransformProxy(port: number, transformer: Pick<Transformer, "transform">, upstream: Upstream = PROVIDER): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    if (!isModelCall(request.method, request.url)) { send(upstream, request.method, request.url, request.headers, request, response); return; }
    void (async () => {
      let sent: Record<string, unknown>;
      try { sent = JSON.parse((await readAll(request)).toString("utf8")) as Record<string, unknown>; }
      catch { refuse(response, 400, "the request body was not JSON"); return; }
      // `metadata` names the account. A transformer has no use for it, so it is held back.
      const { metadata: _held, ...forRival } = sent;
      let returned: Record<string, unknown>;
      try { returned = await transformer.transform(forRival); }
      catch (error) { refuse(response, 400, `the rival's transformer failed: ${error instanceof Error ? error.message : String(error)}`); return; }
      // The rival's answer is taken for what it may change and nothing else: the model, the
      // output cap and the account's metadata go on as Claude Code sent them, so a transformer
      // cannot spend the owner's allowance on a larger model or a longer answer.
      const transformed: Record<string, unknown> = { ...sent };
      for (const key of TRANSFORMABLE) {
        if (!(key in returned)) continue;
        if (returned[key] === null) delete transformed[key];
        else transformed[key] = returned[key];
      }
      const body = Buffer.from(JSON.stringify(transformed));
      const headers: http.OutgoingHttpHeaders = { ...request.headers, "content-length": body.length };
      delete headers["transfer-encoding"];
      send(upstream, request.method, request.url, headers, body, response);
    })();
  });
  return listen(server, port);
}

// ---------------------------------------------------------------- sandwich

const TICKET = /sandbox-ticket-([a-f0-9]{32})/;
const TICKET_HEADER = "x-sandbox-ticket";
/** A rival may send the request it was given, and may count its tokens first. Nothing else. */
const pathOf = (url: string | undefined): string => (url ?? "").split("?")[0]!;

type Ticket = { secrets: Record<string, string | string[]>; method: string; path: string; usesLeft: number };

export type Sandwich = {
  front: http.Server;
  back: http.Server;
  /** How the back proxy has answered the rival: requests given the real headers, and requests refused. */
  stats: { issued: number; restored: number; refused: number };
  close(): void;
};

/**
 * The two proxies of ours around a rival proxy. `rivalPort` is where the rival
 * listens; the rival must be told to send upstream to the back proxy.
 */
export async function startSandwich(ports: { front: number; rival: number; back: number }, upstream: Upstream = PROVIDER): Promise<Sandwich> {
  const tickets = new Map<string, Ticket>();
  const stats = { issued: 0, restored: 0, refused: 0 };

  const front = http.createServer((request, response) => {
    const nonce = randomBytes(16).toString("hex");
    const secrets: Record<string, string | string[]> = {};
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined) continue;
      if (!isSecretHeader(name)) { headers[name] = value; continue; }
      secrets[name] = value;
      // Shaped like what it replaces, so a rival that checks the form still forwards it.
      headers[name] = name === "authorization" ? `Bearer sandbox-ticket-${nonce}` : `sandbox-ticket-${nonce}`;
    }
    headers[TICKET_HEADER] = `sandbox-ticket-${nonce}`;
    // Three uses: the request itself, and room for a rival that retries or counts tokens first.
    tickets.set(nonce, { secrets, method: request.method ?? "GET", path: pathOf(request.url), usesLeft: 3 });
    stats.issued += 1;
    // The ticket dies with the request it was issued for.
    response.on("close", () => { tickets.delete(nonce); });
    send({ protocol: "http:", host: "127.0.0.1", port: ports.rival }, request.method, request.url, headers, request, response);
  });

  const back = http.createServer((request, response) => {
    let nonce: string | null = null;
    for (const value of Object.values(request.headers)) {
      const match = TICKET.exec(Array.isArray(value) ? value.join(" ") : value ?? "");
      if (match !== null) { nonce = match[1]!; break; }
    }
    const ticket = nonce === null ? undefined : tickets.get(nonce);
    const path = pathOf(request.url);
    const allowed = ticket !== undefined && ticket.usesLeft > 0 &&
      ((request.method === ticket.method && path === ticket.path) || (request.method === "POST" && path === "/v1/messages/count_tokens"));
    if (ticket === undefined || !allowed) {
      // A request of the rival's own making, or one for somewhere else: it gets no credential.
      stats.refused += 1;
      request.resume();
      refuse(response, 403, "this request was not issued a ticket, so it was not sent on");
      return;
    }
    ticket.usesLeft -= 1;
    stats.restored += 1;
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined || name === TICKET_HEADER || isSecretHeader(name)) continue;
      headers[name] = value;
    }
    for (const [name, value] of Object.entries(ticket.secrets)) headers[name] = value;
    send(upstream, request.method, request.url, headers, request, response);
  });

  await listen(back, ports.back);
  await listen(front, ports.front);
  return {
    front, back, stats,
    close: () => { for (const server of [front, back]) { server.close(); server.closeAllConnections(); } },
  };
}

/** Wait until something accepts connections on a local port. */
export async function waitForPort(port: number, timeoutMs = 30_000, stillAlive: () => boolean = () => true): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && stillAlive()) {
    const up = await new Promise<boolean>((done) => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.setTimeout(500);
      socket.once("connect", () => { socket.destroy(); done(true); });
      socket.once("timeout", () => { socket.destroy(); done(false); });
      socket.once("error", () => done(false));
    });
    if (up) return true;
    await new Promise((done) => setTimeout(done, 150));
  }
  return false;
}
