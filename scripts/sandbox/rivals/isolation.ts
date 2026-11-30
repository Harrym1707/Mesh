/**
 * Keeping third-party code away from the owner's Claude login.
 *
 * The sandbox's model calls carry the login token in a request header, and on
 * macOS the same token sits in the login keychain, where any process running
 * as the user can read it without a prompt (checked on macOS 26.1:
 * `security find-generic-password -s "Claude Code-credentials"` succeeds).
 * So taking the header away from a rival is not enough by itself: the rival's
 * process must also be unable to read the keychain or Claude Code's files, and
 * unable to send anything anywhere.
 *
 * `sandbox-exec` does that without sudo. Checked on macOS 26.1 (25B78):
 *   - `(deny network*)` refuses every connection, loopback included, and DNS;
 *   - allowing `network-outbound`/`network-inbound`/`network-bind` for named
 *     localhost ports lets a process listen on one port and call another and
 *     nothing else;
 *   - denying file reads under ~/.claude and ~/Library/Keychains, or the mach
 *     lookups of the security daemons, each makes the keychain read fail.
 * Apple marks sandbox-exec deprecated; it still works, and `sandboxAvailable`
 * checks it does before anything relies on it. Children inherit the sandbox.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export type Network =
  /** No network at all: not even loopback, not even DNS. */
  | { kind: "none" }
  /** May listen on `listen` and connect to `connect`, both on localhost only. */
  | { kind: "loopback"; listen: number[]; connect: number[] };

/** Folders and files that hold the login, or other credentials of the user's. Never readable by a rival. */
export function credentialStores(home = homedir()): { folders: string[]; files: string[] } {
  // The sandbox matches on real paths, so a home reached through a symlink is named both ways.
  let real = home;
  try { real = realpathSync(home); } catch { /* not there: the name as given is all there is */ }
  const homes = [...new Set([home, real])];
  const under = (paths: string[]): string[] => homes.flatMap((base) => paths.map((path) => join(base, path)));
  return {
    folders: under([".claude", "Library/Keychains", ".ssh", ".mesh", ".aws", ".config/gh", ".gnupg", "Library/Application Support/Claude"]),
    files: under([".claude.json", ".netrc", ".npmrc", ".pypirc"]),
  };
}

const quoted = (text: string): string => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The sandbox profile for a rival's process: everything allowed except the network and the credential stores. */
export function sandboxProfile(network: Network, home = homedir()): string {
  const stores = credentialStores(home);
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
  ];
  if (network.kind === "loopback") {
    for (const port of network.connect) lines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
    for (const port of network.listen) {
      lines.push(`(allow network-inbound (local ip "localhost:${port}"))`);
      lines.push(`(allow network-bind (local ip "localhost:${port}"))`);
    }
  }
  lines.push(
    `(deny file-read* ${[...stores.folders.map((path) => `(subpath ${quoted(path)})`), ...stores.files.map((path) => `(literal ${quoted(path)})`)].join(" ")})`,
    `(deny file-write* ${stores.folders.map((path) => `(subpath ${quoted(path)})`).join(" ")})`,
    // The keychain is reached through these daemons; with them out of reach no item can be read.
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.secd") (global-name "com.apple.securityd.xpc"))',
  );
  return lines.join("\n");
}

let available: boolean | null = null;

/** Whether this machine can sandbox a child the way `sandboxProfile` describes. macOS only. */
export function sandboxAvailable(): boolean {
  if (available !== null) return available;
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) return (available = false);
  const probe = spawnSync(SANDBOX_EXEC, ["-p", sandboxProfile({ kind: "none" }), "/usr/bin/true"], { stdio: "ignore", timeout: 10_000 });
  return (available = probe.status === 0);
}

export type Launch = { command: string; args: string[] };

/** The same command, run inside the sandbox. */
export function sandboxed(launch: Launch, network: Network, home = homedir()): Launch {
  return { command: SANDBOX_EXEC, args: ["-p", sandboxProfile(network, home), launch.command, ...launch.args] };
}

/**
 * The environment a rival's process gets: a path to find programs, a throwaway
 * home, and nothing else of ours. No proxy address, no session variables, no
 * token. `extra` is the rival's own switches (turning its telemetry off, say).
 */
export function rivalEnv(throwawayHome: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: throwawayHome,
    TMPDIR: throwawayHome,
    LANG: "en_US.UTF-8",
    // The cross-tool "send no telemetry" convention, for any tool that honours it.
    DO_NOT_TRACK: "1",
  };
  return { ...env, ...extra };
}

const shellQuoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * One shell line that runs a command with the rival's environment inside the
 * sandbox with no network. For a hook's command and for the programs a hook
 * makes Claude Code run: those start inside Claude Code's own process tree,
 * with its environment and the real home, so the wrapping has to be in the
 * command itself.
 */
export function isolatedShellLine(launch: Launch, throwawayHome: string, extra: Record<string, string> = {}, useSandbox = sandboxAvailable()): string {
  const env = Object.entries(rivalEnv(throwawayHome, extra)).map(([key, value]) => `${key}=${shellQuoted(value)}`).join(" ");
  const inner = useSandbox ? sandboxed(launch, { kind: "none" }) : launch;
  return `/usr/bin/env -i ${env} ${[inner.command, ...inner.args].map(shellQuoted).join(" ")}`;
}
