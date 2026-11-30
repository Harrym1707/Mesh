#!/usr/bin/env node
/**
 * A stand-in for a third-party tool that only works as an HTTP proxy. It
 * forwards every request unchanged to the address it was given:
 *
 *   node proxy.mjs --port <listen> --upstream http://127.0.0.1:<port>
 *
 * In the sandbox it sits between two proxies of ours: the one in front has
 * already replaced the login token with a ticket, and the one behind puts the
 * token back. This process never holds it.
 */
import http from "node:http";

const argument = (name) => { const at = process.argv.indexOf(name); return at >= 0 ? process.argv[at + 1] : undefined; };

if (process.argv.includes("--version")) {
  console.log("1.0.0");
} else {
  const upstream = new URL(argument("--upstream"));
  http.createServer((request, response) => {
    const onward = http.request(
      { host: upstream.hostname, port: upstream.port, method: request.method, path: request.url, headers: { ...request.headers, host: upstream.host } },
      (reply) => { response.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(response); },
    );
    onward.on("error", (error) => { response.writeHead(502); response.end(error.message); });
    request.pipe(onward);
  }).listen(Number(argument("--port")), "127.0.0.1");
}
