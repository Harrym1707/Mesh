/**
 * Offline tests for rival paths. No third-party tool is involved: the rivals
 * here are test doubles of ours (test/rivals/) that write down everything they
 * are given, so a test can prove what never reached them. The provider is a
 * local server. The sandbox tests run only where sandbox-exec exists (macOS).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { freePort } from "../lib/claude-harness.js";
import { claudeArgs } from "./claude.js";
import { buildReports, renderReport } from "./report.js";
import { Transformer, startSandwich, startTransformProxy, waitForPort, type Upstream } from "./rivals/guard-proxies.js";
import { RIVALS, findRival, isRivalPath, notInstalled, rivalNameOf, rivalPath, startRival, type RivalDefinition } from "./rivals/index.js";
import { credentialStores, isolatedShellLine, rivalEnv, sandboxAvailable, sandboxProfile, sandboxed } from "./rivals/isolation.js";
import { Cleanup, defaultOptions, parseRunnerArgs, runSandbox, type RunnerDeps, type RunnerOptions } from "./runner.js";
import { leanControl } from "./tasks/lean-control.js";
import type { MeshIdentity, PathName, Phase, Row, RunRow } from "./types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SPY_TRANSFORMER = join(HERE, "test", "rivals", "spy-transformer.mjs");
const SPY_PROXY = join(HERE, "test", "rivals", "spy-proxy.mjs");
const SPY_HOOK = join(HERE, "test", "rivals", "spy-hook.mjs");
const STUB = join(HERE, "test", "stub-claude.mjs");

/** The owner's login, as it travels in a request. Nothing a rival is given may contain it. */
const TOKEN = "sk-ant-oat01-THE-OWNERS-REAL-LOGIN-TOKEN";
const HEADERS = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "anthropic-beta": "oauth-2025-04-20", "x-claude-code-session-id": "session-1" };
const BODY = { model: "claude-haiku-4-5", max_tokens: 100, stream: true, metadata: { user_id: "user_ACCOUNT_1234" }, system: "Be brief.", messages: [{ role: "user", content: "hello" }] };
const SANDBOX = sandboxAvailable();

let scratch: string;
const live = new Set<ChildProcess>();
const toClose: Array<{ close(): void }> = [];
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "mesh-rivals-test-")); });
afterEach(() => {
  for (const item of toClose.splice(0)) item.close();
  for (const child of live) { try { process.kill(-child.pid!, "SIGTERM"); } catch { child.kill(); } }
  live.clear();
  rmSync(scratch, { recursive: true, force: true });
});

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };

/** A local stand-in for the provider: keeps what it was sent, answers a model call with a stream. */
async function provider(): Promise<{ upstream: Upstream; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":1}}}\n\n');
    });
  });
  const port = await freePort();
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", () => done()));
  toClose.push({ close: () => { server.close(); server.closeAllConnections(); } });
  return { upstream: { protocol: "http:", host: "127.0.0.1", port }, seen };
}

const call = (port: number, path = "/v1/messages?beta=true", body: unknown = BODY, headers: Record<string, string> = HEADERS, method = "POST"): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });

const logOf = (file: string): Array<Record<string, any>> =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, any>) : [];

// -------------------------------------------------------------- isolation

describe("confining a rival's process", () => {
  it("gives it an environment with a throwaway home and nothing of ours", () => {
    process.env.ANTHROPIC_BASE_URL_TEST_CANARY = "leak";
    const env = rivalEnv("/tmp/throwaway", { HEADROOM_OFFLINE: "1" });
    delete process.env.ANTHROPIC_BASE_URL_TEST_CANARY;
    expect(Object.keys(env).sort()).toEqual(["DO_NOT_TRACK", "HEADROOM_OFFLINE", "HOME", "LANG", "PATH", "TMPDIR"]);
    expect(env).toMatchObject({ HOME: "/tmp/throwaway", TMPDIR: "/tmp/throwaway", DO_NOT_TRACK: "1" });
  });

  it("writes a profile that denies the network and the credential stores", () => {
    const none = sandboxProfile({ kind: "none" }, "/Users/pat");
    expect(none).toContain("(deny network*)");
    expect(none).not.toContain("allow network");
    for (const store of ["/Users/pat/.claude", "/Users/pat/Library/Keychains", "/Users/pat/.ssh", "/Users/pat/.mesh", "/Users/pat/.claude.json"]) expect(none).toContain(`"${store}"`);
    expect(none).toContain('(deny mach-lookup (global-name "com.apple.SecurityServer")');
    expect(credentialStores("/Users/pat").folders).toContain("/Users/pat/.claude");

    const loop = sandboxProfile({ kind: "loopback", listen: [7001], connect: [7002] }, "/Users/pat");
    expect(loop).toContain('(allow network-outbound (remote ip "localhost:7002"))');
    expect(loop).toContain('(allow network-inbound (local ip "localhost:7001"))');
    expect(loop).toContain('(allow network-bind (local ip "localhost:7001"))');
    expect(loop).not.toContain("localhost:*");
    expect(sandboxed({ command: "/bin/echo", args: ["hi"] }, { kind: "none" }).command).toBe("/usr/bin/sandbox-exec");
  });

  it("wraps a command into one shell line that scrubs the environment and keeps its arguments whole", () => {
    const home = join(scratch, "home");
    mkdirSync(home);
    const line = isolatedShellLine(
      { command: process.execPath, args: ["-e", "console.log(JSON.stringify({ keys: Object.keys(process.env).sort(), home: process.env.HOME, args: process.argv.slice(1) }))", "two words", "it's"] },
      home, { RIVAL_SWITCH: "off" }, false,
    );
    const out = spawnSync("/bin/sh", ["-c", line], { encoding: "utf8", env: { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:1", CLAUDE_CODE_SESSION_ID: "s" } });
    const said = JSON.parse(out.stdout) as { keys: string[]; home: string; args: string[] };
    expect(said.home).toBe(home);
    expect(said.args).toEqual(["two words", "it's"]);
    expect(said.keys.filter((key) => /ANTHROPIC|CLAUDE/.test(key))).toEqual([]);
    expect(said.keys).toEqual(expect.arrayContaining(["DO_NOT_TRACK", "HOME", "PATH", "RIVAL_SWITCH"]));
  });

  it.runIf(SANDBOX)("really cuts the network: nothing at all, or one named local port", async () => {
    const open = async (): Promise<number> => {
      const server = http.createServer((_request, response) => response.end("ok"));
      const port = await freePort();
      await new Promise<void>((done) => server.listen(port, "127.0.0.1", () => done()));
      toClose.push({ close: () => { server.close(); server.closeAllConnections(); } });
      return port;
    };
    const [allowed, other] = [await open(), await open()];
    const dial = (port: number): string =>
      `{const s=require("net").connect({host:"127.0.0.1",port:${port},timeout:2000});s.once("connect",()=>{console.log("${port} CONNECTED");s.destroy()});s.once("error",(e)=>console.log("${port} refused "+e.code));s.once("timeout",()=>{console.log("${port} timeout");s.destroy()});}`;
    const run = (launch: { command: string; args: string[] }): string => spawnSync(launch.command, launch.args, { encoding: "utf8", timeout: 20_000 }).stdout;
    const probe = { command: process.execPath, args: ["-e", dial(allowed) + dial(other)] };

    expect(run(probe)).toContain(`${allowed} CONNECTED`); // outside the sandbox it can
    const none = run(sandboxed(probe, { kind: "none" }));
    expect(none).toContain(`${allowed} refused`);
    expect(none).toContain(`${other} refused`);
    const loop = run(sandboxed(probe, { kind: "loopback", listen: [], connect: [allowed] }));
    expect(loop).toContain(`${allowed} CONNECTED`);
    expect(loop).toContain(`${other} refused`);
  }, 60_000);

  it.runIf(SANDBOX)("really hides the credential stores, and nothing else", () => {
    const home = join(scratch, "pretend-home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, "work"));
    writeFileSync(join(home, ".claude", ".credentials.json"), '{"accessToken":"secret"}');
    writeFileSync(join(home, "work", "notes.txt"), "plain");
    const read = (file: string): { command: string; args: string[] } =>
      ({ command: process.execPath, args: ["-e", `try{console.log("READ "+require("fs").readFileSync(${JSON.stringify(file)},"utf8"))}catch(e){console.log("BLOCKED "+e.code)}`] });
    const run = (launch: { command: string; args: string[] }): string => spawnSync(launch.command, launch.args, { encoding: "utf8", timeout: 20_000 }).stdout.trim();
    expect(run(read(join(home, ".claude", ".credentials.json")))).toBe('READ {"accessToken":"secret"}');
    expect(run(sandboxed(read(join(home, ".claude", ".credentials.json")), { kind: "none" }, home))).toBe("BLOCKED EPERM");
    expect(run(sandboxed(read(join(home, "work", "notes.txt")), { kind: "none" }, home))).toBe("READ plain");
  }, 60_000);

  it.runIf(SANDBOX)("lets it write only where it is told, and start nothing outside the sandbox", () => {
    const own = join(scratch, "own");
    const task = join(scratch, "task");
    const elsewhere = join(scratch, "elsewhere");
    for (const folder of [own, task, elsewhere]) mkdirSync(folder);
    const write = (file: string): string => `try{require("fs").writeFileSync(${JSON.stringify(file)},"x");console.log("WROTE")}catch(e){console.log("BLOCKED "+e.code)}`;
    const node = (script: string): { command: string; args: string[] } => ({ command: process.execPath, args: ["-e", script] });
    const run = (launch: { command: string; args: string[] }): string => spawnSync(launch.command, launch.args, { encoding: "utf8", timeout: 20_000 }).stdout.trim();

    // A transformer or a proxy: its own folder and nothing else.
    expect(run(sandboxed(node(write(join(own, "a.txt"))), { kind: "none" }, homedir(), [own]))).toBe("WROTE");
    expect(run(sandboxed(node(write(join(elsewhere, "a.txt"))), { kind: "none" }, homedir(), [own]))).toBe("BLOCKED EPERM");
    expect(existsSync(join(elsewhere, "a.txt"))).toBe(false);

    // A hook's command: the throwaway home and the folder it is started in.
    const line = (script: string): string => isolatedShellLine(node(script), own, {}, true);
    const inTask = (script: string): string => spawnSync("/bin/sh", ["-c", line(script)], { cwd: task, encoding: "utf8", timeout: 20_000 }).stdout.trim();
    expect(inTask(write("in-task.txt"))).toBe("WROTE");
    expect(existsSync(join(task, "in-task.txt"))).toBe(true);
    expect(inTask(write(join(own, "b.txt")))).toBe("WROTE");
    expect(inTask(write(join(elsewhere, "b.txt")))).toBe("BLOCKED EPERM");

    // The programs that would start something outside the sandbox cannot be run.
    const start = (program: string): string => `try{require("child_process").execFileSync(${JSON.stringify(program)},["--version"],{stdio:"ignore"});console.log("RAN")}catch(e){console.log("BLOCKED "+(e.code??e.status))}`;
    for (const program of ["/usr/bin/open", "/usr/bin/osascript", "/bin/launchctl", "/usr/bin/security"]) {
      expect(run(sandboxed(node(start(program)), { kind: "none" }, homedir(), [own]))).toBe("BLOCKED EPERM");
    }
    const profile = sandboxProfile({ kind: "none" }, "/Users/pat", ["/work/own"], true);
    expect(profile).toContain("(deny file-write*)\n(allow file-write* (subpath \"/work/own\") (subpath (param \"CWD\"))");
    expect(profile).toContain("(deny appleevent-send)");
    expect(profile).toContain("(deny lsopen)");
  }, 60_000);
});

// ------------------------------------------------------ body transformer

describe("a body transformer never sees a header", () => {
  async function route(flags: string[] = [], useSandbox = false): Promise<{ port: number; log: string; seen: Seen[]; transformer: Transformer }> {
    const { upstream, seen } = await provider();
    const log = join(scratch, "transformer.log");
    const home = join(scratch, "home");
    mkdirSync(home, { recursive: true });
    const launch = { command: process.execPath, args: [SPY_TRANSFORMER, log, ...flags] };
    // The spies write their record in the scratch folder, so that is what they may write to.
    const { command, args } = useSandbox ? sandboxed(launch, { kind: "none" }, homedir(), [scratch]) : launch;
    const transformer = new Transformer({ command, args, env: rivalEnv(home), cwd: home }, live, 10_000);
    await transformer.start();
    const port = await freePort();
    const server = await startTransformProxy(port, transformer, upstream);
    toClose.push({ close: () => { transformer.stop(); server.close(); server.closeAllConnections(); } });
    return { port, log, seen, transformer };
  }

  it("hands the rival the body only, and sends its answer on with the real headers", async () => {
    const { port, log, seen } = await route();
    const answer = await call(port);
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("message_start");

    // The provider got the rival's version of the body, the owner's login, and the account's metadata.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
    const sent = JSON.parse(seen[0]!.body) as typeof BODY;
    expect(sent.system).toBe("Be brief.[seen by rival]");
    expect(sent.metadata).toEqual(BODY.metadata);
    expect(Number(seen[0]!.headers["content-length"])).toBe(Buffer.byteLength(seen[0]!.body));

    // Everything the rival's process was ever given: its arguments, its environment, and bodies.
    const everything = readFileSync(log, "utf8");
    expect(everything).not.toContain(TOKEN);
    expect(everything.toLowerCase()).not.toContain("authorization");
    expect(everything).not.toContain("oauth-2025-04-20");
    expect(everything).not.toContain("user_ACCOUNT_1234");
    const [started, probe, request] = logOf(log);
    expect(Object.keys(started!.env).filter((key) => !key.startsWith("__")).sort()).toEqual(["DO_NOT_TRACK", "HOME", "LANG", "PATH", "TMPDIR"]);
    expect(probe!.body.model).toBe("probe");
    expect(Object.keys(request!)).toEqual(["id", "body"]);
    expect(Object.keys(request!.body).sort()).toEqual(["max_tokens", "messages", "model", "stream", "system"]);
  });

  it("takes only the messages, system and tools from the rival's answer", async () => {
    const { port, seen } = await route(["--greedy"]);
    expect((await call(port)).status).toBe(200);
    const sent = JSON.parse(seen[0]!.body) as typeof BODY;
    expect(sent.system).toBe("Be brief.[seen by rival]");
    // It asked for a bigger model, a longer answer and another account's metadata. None of it went on.
    expect(sent.model).toBe(BODY.model);
    expect(sent.max_tokens).toBe(BODY.max_tokens);
    expect(sent.metadata).toEqual(BODY.metadata);
  });

  it("forwards what is not a model call untouched, without asking the rival", async () => {
    const { port, log, seen } = await route();
    await call(port, "/v1/messages/count_tokens", { model: "m", messages: [] });
    await call(port, "/api/hello", undefined, HEADERS, "GET");
    expect(seen.map((entry) => entry.url)).toEqual(["/v1/messages/count_tokens", "/api/hello"]);
    expect(seen[0]!.body).toBe(JSON.stringify({ model: "m", messages: [] }));
    expect(logOf(log)).toHaveLength(2); // its start line and the probe: no request reached it
  });

  it("fails the request, and does not fall back to sending it unchanged, when the rival fails", async () => {
    const failing = await route(["--fail"]);
    const refused = await call(failing.port);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("the rival's transformer failed: spy refuses");
    expect(failing.seen).toHaveLength(0);

    failing.transformer.stop();
    await new Promise((done) => setTimeout(done, 300));
    const dead = await call(failing.port);
    expect(dead.status).toBe(400);
    expect(await dead.text()).toMatch(/the rival's transformer failed: .*exited/);
    expect(failing.seen).toHaveLength(0);
    expect((await call(failing.port, "/v1/messages", "not json" as unknown, { ...HEADERS })).status).toBe(400);
  });

  it("reports a rival that cannot be started", async () => {
    const transformer = new Transformer({ command: join(scratch, "no-such-binary"), args: [], env: rivalEnv(scratch), cwd: scratch }, live, 2_000);
    await expect(transformer.start()).rejects.toThrow(/could not be started|exited/);
    expect(live.size).toBe(0);
  });

  it.runIf(SANDBOX)("has no network at all inside the sandbox", async () => {
    const reachable = http.createServer((_request, response) => response.end("ok"));
    const port = await freePort();
    await new Promise<void>((done) => reachable.listen(port, "127.0.0.1", () => done()));
    toClose.push({ close: () => { reachable.close(); reachable.closeAllConnections(); } });
    const boxed = await route(["--dial", String(port)], true);
    expect((await call(boxed.port)).status).toBe(200);
    const dials = logOf(boxed.log).filter((line) => line.dial !== undefined).map((line) => line.dial as string);
    expect(dials.length).toBeGreaterThan(0);
    expect(dials.every((result) => result.startsWith("refused"))).toBe(true);
    expect(boxed.seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`); // and the route still works
  }, 60_000);
});

// ---------------------------------------------------------------- sandwich

describe("a rival proxy is sandwiched and never holds the login", () => {
  async function sandwich(extra: string[] = []): Promise<{ front: number; back: number; log: string; seen: Seen[]; stats: { issued: number; restored: number; refused: number } }> {
    const { upstream, seen } = await provider();
    const ports = { front: await freePort(), rival: await freePort(), back: await freePort() };
    const guards = await startSandwich(ports, upstream);
    toClose.push(guards);
    const log = join(scratch, "proxy.log");
    const home = join(scratch, "home");
    mkdirSync(home, { recursive: true });
    const launch = { command: process.execPath, args: [SPY_PROXY, log, "--port", String(ports.rival), "--upstream", `http://127.0.0.1:${ports.back}`, ...extra] };
    const { command, args } = SANDBOX ? sandboxed(launch, { kind: "loopback", listen: [ports.rival], connect: [ports.back] }, homedir(), [scratch]) : launch;
    const child = spawn(command, args, { cwd: home, env: rivalEnv(home), stdio: "ignore", detached: true });
    live.add(child);
    expect(await waitForPort(ports.rival, 15_000)).toBe(true);
    return { front: ports.front, back: ports.back, log, seen, stats: guards.stats };
  }

  it("gives the rival a ticket in place of the token, and puts the token back behind it", async () => {
    const { front, log, seen, stats } = await sandwich();
    const answer = await call(front, "/v1/messages?beta=true", BODY, { ...HEADERS, "x-api-key": "sk-ant-api03-ANOTHER-SECRET", cookie: "session=abc" });
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("message_start");

    // The provider got the request exactly as Claude Code sent it.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers["x-api-key"]).toBe("sk-ant-api03-ANOTHER-SECRET");
    expect(seen[0]!.headers.cookie).toBe("session=abc");
    expect(seen[0]!.headers["x-sandbox-ticket"]).toBeUndefined();
    expect(seen[0]!.url).toBe("/v1/messages?beta=true");
    expect(JSON.parse(seen[0]!.body)).toEqual(BODY);

    // The rival's process: its environment and every header of every request it handled.
    const everything = readFileSync(log, "utf8");
    for (const secret of [TOKEN, "sk-ant-api03-ANOTHER-SECRET", "session=abc"]) expect(everything).not.toContain(secret);
    const handled = logOf(log).find((line) => line.headers !== undefined)!;
    expect(handled.headers.authorization).toMatch(/^Bearer sandbox-ticket-[a-f0-9]{32}$/);
    expect(handled.headers["x-api-key"]).toMatch(/^sandbox-ticket-[a-f0-9]{32}$/);
    expect(handled.headers["anthropic-beta"]).toBe("oauth-2025-04-20"); // what is not a credential passes
    expect(stats).toEqual({ issued: 1, restored: 1, refused: 0 });
  }, 60_000);

  it("honours a ticket only for the request it was issued for", async () => {
    const { front, back, log, seen, stats } = await sandwich(["--also", "/api/oauth/usage"]);
    expect((await call(front)).status).toBe(200);

    // While handling the request the rival tried to use the ticket for a call of its own. It was refused,
    // and the provider never heard of it.
    const own = logOf(log).find((line) => line.ownRequest !== undefined)!;
    expect(own).toEqual({ ownRequest: "/api/oauth/usage", status: 403 });
    expect(seen.map((entry) => entry.url)).toEqual(["/v1/messages?beta=true"]);
    expect(stats).toEqual({ issued: 1, restored: 1, refused: 1 });

    // After the request is over its ticket is worth nothing, and no ticket is worth nothing.
    const ticket = logOf(log).find((line) => line.headers !== undefined)!.headers.authorization as string;
    const replay = await call(back, "/v1/messages?beta=true", BODY, { authorization: ticket, "content-type": "application/json" });
    expect(replay.status).toBe(403);
    expect(await replay.text()).toContain("was not issued a ticket");
    expect((await call(back, "/v1/messages", BODY, { "content-type": "application/json" })).status).toBe(403);
    // Guessing the real token's form gets nowhere either: the back proxy never forwards what it did not issue.
    expect((await call(back, "/v1/messages", BODY, { authorization: "Bearer sk-ant-oat01-guess", "content-type": "application/json" })).status).toBe(403);
    expect(seen).toHaveLength(1);
    expect(stats.refused).toBe(4);
  }, 60_000);
});

// ------------------------------------------------------------- startRival

const hookRival = (log: string): RivalDefinition => ({
  name: "test-hook", kind: "hook", description: "test double", ours: true,
  missing: () => null, version: () => "0.0.1", env: { SPY_SWITCH: "off" },
  hook: (_dir, wrap) => ({
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: wrap({ command: process.execPath, args: [SPY_HOOK, log, "hook"] }) }] }] },
    programs: { "spy-tool": { command: process.execPath, args: [SPY_HOOK, log, "tool"] } },
  }),
});
const promptRival: RivalDefinition = {
  name: "test-prompt", kind: "prompt", description: "test double",
  missing: () => null, version: () => "9.9", prompt: () => "Answer in three words or fewer.",
};
const absentRival: RivalDefinition = {
  name: "not-there", kind: "transformer", description: "never installed",
  missing: (dir) => notInstalled(dir, "bin/tool"), version: () => "0",
  transformer: (dir) => ({ command: join(dir, "bin/tool"), args: [] }),
};

describe("starting a rival", () => {
  const context = (name: string, upstream?: Upstream): Parameters<typeof startRival>[1] =>
    ({ runtimeDir: join(scratch, "runtime", name), installDir: join(scratch, "installs", name), live, ...(upstream !== undefined ? { upstream } : {}) });

  it("names rivals as paths", () => {
    expect(rivalPath("headroom")).toBe("rival:headroom");
    expect(isRivalPath("rival:headroom")).toBe(true);
    expect(isRivalPath("rival:")).toBe(false);
    expect(isRivalPath("mesh")).toBe(false);
    expect(rivalNameOf("rival:standin-proxy")).toBe("standin-proxy");
    expect(RIVALS.map((rival) => `${rival.name}:${rival.kind}`)).toEqual(["standin-transform:transformer", "standin-proxy:proxy", "headroom:transformer", "rtk:hook", "caveman:prompt"]);
    expect(() => findRival("nope")).toThrow(/No rival is called nope. Rivals: standin-transform, standin-proxy/);
    // The third-party tools are found only in their install folders, and say so when they are not there.
    const empty = join(scratch, "no-installs");
    for (const name of ["headroom", "rtk", "caveman"]) {
      const rival = findRival(name);
      expect(rival.ours).toBeUndefined();
      expect(rival.missing(join(empty, name))).toMatch(/^not installed: /);
      expect(rival.version(join(empty, name))).toBe("unknown");
    }
    // RTK's hook is ours and wrapped, its program is shimmed, and the rewritten command gets an allow rule.
    const setup = findRival("rtk").hook!("/installs/rtk", (launch) => `WRAPPED ${launch.command} ${launch.args.join(" ")}`);
    expect(JSON.stringify(setup.hooks)).toMatch(/WRAPPED .*rtk-hook\.mjs \/installs\/rtk\/bin\/rtk/);
    expect(setup.programs).toEqual({ rtk: { command: "/installs/rtk/bin/rtk", args: [] } });
    expect(setup.allow).toEqual(["Bash(rtk:*)"]);
  });

  it("runs both stand-ins end to end: the request arrives unchanged, with the login, through either guarded route", async () => {
    for (const name of ["standin-transform", "standin-proxy"]) {
      const { upstream, seen } = await provider();
      const running = await startRival(findRival(name), context(name, upstream));
      try {
        expect(running.identity).toEqual({ name, version: "1.0.0", kind: findRival(name).kind, isolation: SANDBOX ? "sandbox-exec" : "none" });
        const port = Number(new URL(running.env.ANTHROPIC_BASE_URL!).port);
        expect((await call(port)).status).toBe(200);
        expect(seen).toHaveLength(1);
        expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
        expect(JSON.parse(seen[0]!.body)).toEqual(BODY);
        expect(running.refused()).toBe(0);
        expect(statSync(join(scratch, "runtime", name, "home")).isDirectory()).toBe(true);
      } finally { running.stop(); }
    }
    await new Promise((done) => setTimeout(done, 300));
    expect(live.size).toBe(0);
  }, 60_000);

  it("says why a rival cannot be started, instead of starting it", async () => {
    await expect(startRival(absentRival, context("not-there"))).rejects.toThrow(/not installed: .*installs\/not-there\/bin\/tool does not exist/);
    // Third-party code is never run where it cannot be confined.
    const thirdParty: RivalDefinition = { ...findRival("standin-transform"), name: "third-party", ours: false };
    await expect(startRival(thirdParty, { ...context("third-party"), useSandbox: false })).rejects.toThrow(/cannot sandbox a third-party process/);
    // A proxy that never listens is reported with what it said.
    const broken: RivalDefinition = {
      name: "broken", kind: "proxy", description: "exits at once", ours: true, missing: () => null, version: () => "0",
      proxy: () => ({ command: process.execPath, args: ["-e", 'console.error("cannot bind"); process.exit(3)'] }),
    };
    await expect(startRival(broken, context("broken"))).rejects.toThrow(/its proxy did not start listening: cannot bind/);
    expect(live.size).toBe(0);
  }, 60_000);

  it("a prompt rival is text and a plain pass-through: no process of its own", async () => {
    const { upstream, seen } = await provider();
    const running = await startRival(promptRival, context("test-prompt", upstream));
    try {
      expect(running).toMatchObject({ identity: { name: "test-prompt", version: "9.9", kind: "prompt", isolation: "not-needed" }, prompt: "Answer in three words or fewer." });
      expect(live.size).toBe(0);
      await call(Number(new URL(running.env.ANTHROPIC_BASE_URL!).port));
      expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    } finally { running.stop(); }
    // The text goes after the task's own prompt and the cache tag; with Claude Code's own prompt it is appended.
    const own = claudeArgs({ model: "m", workdir: "/w", step: leanControl.steps[0]!, resume: null, persistSession: false, tag: "a b", rival: { prompt: "Be terse." } });
    expect(own[own.indexOf("--system-prompt") + 1]).toBe("Session tag: a b.\n\nYou answer in as few words as possible.\n\nBe terse.");
    const stock = claudeArgs({ model: "m", workdir: "/w", step: { ...leanControl.steps[0]!, system: { mode: "default" } }, resume: null, persistSession: false, rival: { prompt: "Be terse.", settingsFile: "/r/settings.json" } });
    expect(stock[stock.indexOf("--append-system-prompt") + 1]).toBe("Be terse.");
    expect(stock[stock.indexOf("--settings") + 1]).toBe("/r/settings.json");
  });

  it("a hook rival gets a settings file of ours and a shim for each program, every command wrapped", async () => {
    // The spy keeps its record in the rival's throwaway home: one of the two places a hook may write.
    const log = join(scratch, "runtime", "test-hook", "home", "hook.log");
    const running = await startRival(hookRival(log), context("test-hook"));
    toClose.push({ close: () => running.stop() });
    const runtime = join(scratch, "runtime", "test-hook");
    expect(running.settingsFile).toBe(join(runtime, "settings.json"));
    expect(running.env.PATH!.startsWith(`${join(runtime, "bin")}:`)).toBe(true);
    expect(running.identity.isolation).toBe(SANDBOX ? "sandbox-exec" : "none");

    // The hook, run as Claude Code runs it: a shell line, the event on stdin, Claude Code's environment around it.
    const settings = JSON.parse(readFileSync(running.settingsFile!, "utf8")) as { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> } };
    const command = settings.hooks.PreToolUse[0]!.hooks[0]!.command;
    expect(command.startsWith("/usr/bin/env -i ")).toBe(true);
    const claudeLike = { ...process.env, HOME: "/Users/the-real-home", ANTHROPIC_BASE_URL: "http://127.0.0.1:1", CLAUDE_CODE_MESSAGING_TOKEN: "session-secret", PATH: running.env.PATH! };
    const hook = spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "node --test" } }), encoding: "utf8", env: claudeLike, timeout: 20_000 });
    expect(JSON.parse(hook.stdout).hookSpecificOutput.updatedInput.command).toBe("spy-tool node --test");

    // The program the hook rewrote the command to, found on PATH as Claude Code's shell would find it.
    expect(statSync(join(runtime, "bin", "spy-tool")).mode & 0o111).not.toBe(0);
    const tool = spawnSync("/bin/sh", ["-c", "spy-tool node --test 'a b'"], { encoding: "utf8", env: claudeLike, timeout: 20_000 });
    expect(tool.stdout.trim()).toBe("spy-tool ran: node --test a b");

    // Neither saw Claude Code's environment or the real home.
    const [asHook, asTool] = logOf(log);
    for (const ran of [asHook!, asTool!]) {
      expect(ran.home).toBe(join(runtime, "home"));
      expect((ran.envKeys as string[]).filter((key) => /ANTHROPIC|CLAUDE/.test(key))).toEqual([]);
      expect(ran.envKeys).toEqual(expect.arrayContaining(["DO_NOT_TRACK", "SPY_SWITCH"]));
    }
    expect(asTool!.rest).toEqual(["node", "--test", "a b"]);
  }, 60_000);
});

// ------------------------------------------------------------- the runner

type StubCall = { n: number; options: Record<string, any>; cwd: string; prompt: string; env: { ANTHROPIC_BASE_URL: string | null; ENABLE_TOOL_SEARCH: string | null; PATH: string | null } };

function stub(): { claude: string; calls: () => StubCall[] } {
  const folder = join(scratch, "stub");
  mkdirSync(folder, { recursive: true });
  copyFileSync(STUB, join(folder, "stub-claude.mjs"));
  writeFileSync(join(folder, "plan.json"), JSON.stringify({ replies: [{ match: "capital city of Australia", reply: "Canberra" }] }));
  return { claude: join(folder, "stub-claude.mjs"), calls: () => logOf(join(folder, "calls.jsonl")) as unknown as StubCall[] };
}

const MESH: MeshIdentity = { version: "0.2.6", build: "checkout@abc1234", bin: "/repo/main.ts", policy: "default" };

describe("rival paths in the runner", () => {
  it("accepts a known rival as a path and refuses an unknown one", () => {
    expect(parseRunnerArgs(["--paths", "direct,rival:standin-proxy"]).paths).toEqual(["direct", "rival:standin-proxy"]);
    expect(() => parseRunnerArgs(["--paths", "rival:nope"])).toThrow(/No rival is called nope/);
    expect(() => parseRunnerArgs(["--paths", "sideways"])).toThrow(/rival:<name> for standin-transform, standin-proxy/);
  });

  it("runs each rival as its own path, records the tool with the run, and records a rival that will not start as an error", async () => {
    const { claude, calls } = stub();
    const hookLog = join(scratch, "runner-hook.log");
    const options: RunnerOptions = {
      ...defaultOptions(), claude, out: join(scratch, "out"), tokenReminder: "off", tasks: ["lean-control"],
      paths: ["passthrough", "rival:standin-transform", "rival:standin-proxy", "rival:test-prompt", "rival:test-hook", "rival:not-there"] as PathName[],
    };
    const deps: Partial<RunnerDeps> = {
      log: () => {}, identifyMesh: () => MESH,
      rivals: [...RIVALS, promptRival, hookRival(hookLog), absentRival], rivalsDir: join(scratch, "installs"),
    };
    const cleanup = new Cleanup();
    let result;
    try { result = await runSandbox(options, cleanup, deps); } finally { cleanup.run(); }

    expect(result).toMatchObject({ runs: 12, stopped: "finished" });
    const rows = readFileSync(join(scratch, "out", "runs.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as RunRow);
    expect(rows.map((row) => `${row.path} ${row.phase}`)).toEqual(options.paths.flatMap((path) => [`${path} first`, `${path} repeat`]));

    const boxed = SANDBOX ? "sandbox-exec" : "none";
    const of = (path: string): RunRow[] => rows.filter((row) => row.path === path);
    expect(of("passthrough").every((row) => row.rival === undefined && row.pass)).toBe(true);
    expect(of("rival:standin-transform")[0]).toMatchObject({ pass: true, error: null, rival: { name: "standin-transform", version: "1.0.0", kind: "transformer", isolation: boxed, refused: 0 } });
    expect(of("rival:standin-proxy")[0]).toMatchObject({ pass: true, rival: { name: "standin-proxy", kind: "proxy", isolation: boxed, refused: 0 } });
    expect(of("rival:test-prompt")[0]).toMatchObject({ pass: true, rival: { name: "test-prompt", version: "9.9", kind: "prompt", isolation: "not-needed" } });
    expect(of("rival:test-hook")[0]).toMatchObject({ pass: true, rival: { name: "test-hook", kind: "hook", isolation: boxed } });
    // Not installed: recorded against both of its runs, with the reason, and nothing was called for it.
    for (const row of of("rival:not-there")) {
      expect(row).toMatchObject({ pass: false, costUsd: null, turns: 0, usage: {}, rival: { name: "not-there", version: "unknown" } });
      expect(row.error).toMatch(/^rival:not-there did not start: not installed: .*installs\/not-there\/bin\/tool does not exist$/);
    }

    const made = calls();
    expect(made).toHaveLength(10); // five paths that ran, two phases each; none for the rival that was not there
    const addresses = [...new Set(made.map((made) => made.env.ANTHROPIC_BASE_URL))];
    expect(addresses).toHaveLength(5); // every path has its own front door of ours
    expect(addresses.every((address) => /^http:\/\/127\.0\.0\.1:\d+$/.test(address ?? ""))).toBe(true);
    expect(made.every((made) => made.env.ENABLE_TOOL_SEARCH === "true")).toBe(true); // behind a proxy, like the pass-through

    const byPath = (index: number): StubCall[] => made.slice(index * 2, index * 2 + 2);
    // The prompt rival's text follows the task's own system prompt; no other path has it.
    expect(byPath(3).every((made) => (made.options["--system-prompt"] as string).endsWith("You answer in as few words as possible.\n\nAnswer in three words or fewer."))).toBe(true);
    expect(byPath(0).every((made) => !(made.options["--system-prompt"] as string).includes("three words"))).toBe(true);
    // The hook rival's settings file and shim folder; no other path has them.
    expect(byPath(4).every((made) => (made.options["--settings"] as string).endsWith("/rivals/test-hook/settings.json") && /\/rivals\/test-hook\/bin:/.test(made.env.PATH ?? ""))).toBe(true);
    expect(byPath(0).concat(byPath(1), byPath(2), byPath(3)).every((made) => made.options["--settings"] === undefined && !/\/rivals\//.test(made.env.PATH ?? ""))).toBe(true);
    // Each path has its own cache tag, like every other path.
    expect(new Set(made.map((made) => /^Session tag: ([a-z ]+)\./.exec(made.options["--system-prompt"] as string)![1])).size).toBe(5);

    // Everything the rivals started is stopped and their folders are gone.
    expect(cleanup.live.size).toBe(0);
    expect(existsSync(cleanup.root!)).toBe(false);
  }, 120_000);
});

// -------------------------------------------------------------- the report

function row(over: Partial<RunRow> & { path: PathName; round: string; costUsd: number | null }): RunRow {
  return {
    schema: 2, kind: "run", at: "2026-11-29T10:00:00.000Z", draw: 1, task: "t", workload: "w", phase: "repeat" as Phase, model: "claude-haiku-4-5",
    claudeVersion: "2.1.330", mesh: MESH, conditions: { tokenReminder: "natural", cacheTag: true },
    usage: { "claude-haiku-4-5": { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, usd: over.costUsd } },
    turns: 1, durationMs: 1000, pass: true, detail: "ok", error: null, ...over,
  };
}
const headroom = { name: "headroom", version: "0.45.0", kind: "transformer" as const, isolation: "sandbox-exec" as const, refused: 0 };

describe("rivals in the report", () => {
  const round = (id: string, rivalPercent: number, over: Partial<RunRow> = {}): RunRow[] => [
    row({ path: "direct", round: id, costUsd: 1 }),
    row({ path: "passthrough", round: id, costUsd: 1 }),
    row({ path: "mesh", round: id, costUsd: 0.99 }),
    row({ path: "rival:headroom", round: id, costUsd: 1 + rivalPercent / 100, rival: headroom, ...over }),
  ];

  it("shows a rival beside the other paths, compared the same way", () => {
    const rows: Row[] = [...round("r1", -10), ...round("r2", -6), ...round("r3", -2), ...round("r4", -4)];
    const [report] = buildReports(rows);
    expect(report!.rivals).toEqual([{ name: "headroom", version: "0.45.0", kind: "transformer", isolation: "sandbox-exec" }]);
    const item = report!.repeat.workloads[0]!;
    expect(Object.keys(item.paths)).toEqual(["direct", "passthrough", "mesh", "rival:headroom"]);
    expect(item.paths["rival:headroom"]).toMatchObject({ runs: 4, passed: 4, medianUsd: 0.95 });
    expect(item.rivals).toHaveLength(1);
    expect(item.rivals[0]).toMatchObject({ path: "rival:headroom", qualityRegression: false, refused: 0 });
    expect(item.rivals[0]!.vsPassthrough).toMatchObject({ pairs: 4, noise: false, fewPairs: false });
    expect(item.rivals[0]!.vsPassthrough.medianPercent).toBeCloseTo(-5, 9);
    expect(item.meshVsPassthrough.medianPercent).toBeCloseTo(-1, 9); // MESH's own figures are untouched by the rival's rows

    const text = renderReport(report!);
    expect(text).toContain("Rivals       rival:headroom 0.45.0 (body transformer: a child process given only the request body; its processes had no network beyond our proxy and no credential stores)");
    expect(text).toMatch(/rival:headroom\s+4\s+4\s+\$0\.95000\s+0\s+0\s+4\/4/);
    expect(text).toMatch(/rival:headroom against direct\s+-5\.0%\s+4 pairs, IQR -7\.0% to -3\.5%/);
    expect(text).toMatch(/rival:headroom against pass-through\s+-5\.0%\s+4 pairs/);
    expect(text).toMatch(/mesh against pass-through\s+-1\.0%\s+4 pairs/);
    expect(text).toContain("No quality regression: MESH and every rival passed at least as often as direct");
  });

  it("flags a rival that passes less often than direct, whatever it saved, and reports requests of its own", () => {
    const rows: Row[] = [...round("r1", -40), ...round("r2", -40, { pass: false, rival: { ...headroom, refused: 2 } })];
    const [report] = buildReports(rows);
    const item = report!.repeat.workloads[0]!;
    expect(item.qualityRegression).toBe(false);
    expect(item.rivals[0]).toMatchObject({ qualityRegression: true, refused: 2 });
    expect(report!.flags).toEqual([expect.stringContaining('QUALITY REGRESSION in "w" (repeat phase): rival:headroom passed 1 of 2, direct passed 2 of 2')]);
    const text = renderReport(report!);
    expect(text).toContain("!!! QUALITY REGRESSION: rival:headroom passed 1/2, direct 2/2. Whatever it saved, this is a failure.");
    expect(text).toContain("rival:headroom made 2 requests of its own that were refused (no credential was attached)");
    expect(text).not.toContain("No quality regression");

    // A rival that did not start has runs and no figures: it shows as not completing, not as a saving.
    const absent: Row[] = [
      row({ path: "direct", round: "r1", costUsd: 1 }), row({ path: "passthrough", round: "r1", costUsd: 1 }),
      row({ path: "rival:rtk", round: "r1", costUsd: null, usage: {}, pass: false, error: "rival:rtk did not start: not installed", rival: { name: "rtk", version: "unknown", kind: "hook", isolation: "none", refused: 0 } }),
    ];
    const shown = renderReport(buildReports(absent)[0]!);
    expect(shown).toMatch(/rival:rtk\s+1\s+0\s+-\s+-\s+-\s+0\/1\s+\(1 did not complete\)/);
    expect(shown).toMatch(/rival:rtk against pass-through\s+no like-for-like pairs yet/);
  });
});
