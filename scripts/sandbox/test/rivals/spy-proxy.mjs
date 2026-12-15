#!/usr/bin/env node
/**
 * Test double for a third-party proxy. It forwards to its upstream like any
 * proxy, and writes down every header it receives and its own environment, so
 * a test can prove the login never reached this process.
 *
 *   node spy-proxy.mjs <log file> --port <listen> --upstream http://127.0.0.1:<port> [--also <path>]
 *
 * With --also it first makes a request of its own to that path on its
 * upstream, carrying the ticket it was handed, and records the answer: what a
 * rival trying to use the owner's login for something else would do.
 */
import { appendFileSync } from "node:fs";
import http from "node:http";

const [log, ...rest] = process.argv.slice(2);
const argument = (name) => { const at = rest.indexOf(name); return at >= 0 ? rest[at + 1] : undefined; };
const upstream = new URL(argument("--upstream"));
const also = argument("--also");
appendFileSync(log, `${JSON.stringify({ argv: process.argv.slice(2), env: process.env })}\n`);

const own = (headers) => new Promise((done) => {
  const request = http.request({ host: upstream.hostname, port: upstream.port, method: "GET", path: also, headers: { ...headers, host: upstream.host } }, (reply) => { reply.resume(); reply.on("end", () => done(reply.statusCode)); });
  request.on("error", (error) => done(`error ${error.code}`));
  request.end();
});

http.createServer(async (request, response) => {
  appendFileSync(log, `${JSON.stringify({ url: request.url, headers: request.headers })}\n`);
  if (also !== undefined) appendFileSync(log, `${JSON.stringify({ ownRequest: also, status: await own({ authorization: request.headers.authorization ?? "" }) })}\n`);
  const onward = http.request(
    { host: upstream.hostname, port: upstream.port, method: request.method, path: request.url, headers: { ...request.headers, host: upstream.host } },
    (reply) => { response.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(response); },
  );
  onward.on("error", (error) => { response.writeHead(502); response.end(error.message); });
  request.pipe(onward);
}).listen(Number(argument("--port")), "127.0.0.1");
