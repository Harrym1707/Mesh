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
 *
 * Reading the login is one way to lose it; being left on the machine is the
 * other. A process that may write anywhere can add a line to a shell start-up
 * file or drop a launch agent, and that runs later, outside the sandbox, with
 * the keychain and the network. So a rival may write only inside the folders
 * it is given (its throwaway home, and for a hook the task's own folder), and
 * may not start anything outside the sandbox: no Apple events, no opening an
 * app or a file through LaunchServices, no `open`, `osascript`, `launchctl`,
 * `security`, `crontab`, `at`, `ssh` or `sudo`. Checked on macOS 26.1: each
 * is refused, and node and python still start and run.
 *
 * What this does not stop: code that speaks to launchd directly instead of
 * through `launchctl`. That is a deliberate escape, not telemetry or a
 * careless default; the pinned versions and the registries are the guard
 * against it.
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

/** A path as given and as it really is: the sandbox matches on real paths (/tmp is /private/tmp). */
const bothNames = (path: string): string[] => {
  try { return [...new Set([path, realpathSync(path)])]; } catch { return [path]; }
};

/** Programs that start something outside the sandbox, or reach a credential by another door. */
const NEVER_RUN = ["/usr/bin/open", "/usr/bin/osascript", "/bin/launchctl", "/usr/bin/security", "/usr/bin/crontab", "/usr/bin/at", "/usr/bin/ssh", "/usr/bin/sudo"];
/** The name of the profile parameter that carries the working directory, for a command wrapped into a shell line. */
const CWD_PARAM = "CWD";

/**
 * The sandbox profile for a rival's process. It may read anything except the
 * credential stores, write only under `writable` (and under the working
 * directory when `cwdWritable`, passed as the profile parameter CWD), use the
 * network only as `network` says, and start nothing outside the sandbox.
 */
export function sandboxProfile(network: Network, home = homedir(), writable: string[] = [], cwdWritable = false): string {
  const stores = credentialStores(home);
  const mayWrite = [
    ...writable.flatMap(bothNames).map((path) => `(subpath ${quoted(path)})`),
    ...(cwdWritable ? [`(subpath (param "${CWD_PARAM}"))`] : []),
    '(literal "/dev/null")', '(literal "/dev/zero")', '(literal "/dev/dtracehelper")', '(literal "/dev/tty")',
    '(regex #"^/dev/ttys[0-9]+$")', '(regex #"^/dev/fd/[0-9]+$")',
  ];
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
    // Later rules win: nothing is writable, then the given folders are, then the stores are not again.
    "(deny file-write*)",
    `(allow file-write* ${mayWrite.join(" ")})`,
    `(deny file-write* ${stores.folders.map((path) => `(subpath ${quoted(path)})`).join(" ")})`,
    // The keychain is reached through these daemons; with them out of reach no item can be read.
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.secd") (global-name "com.apple.securityd.xpc"))',
    // Nothing is started outside the sandbox: no Apple events, no LaunchServices, none of the programs that do it.
    "(deny appleevent-send)",
    "(deny lsopen)",
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.lsd.open") (global-name "com.apple.lsd.mapdb") (global-name "com.apple.coreservices.appleevents") (global-name "com.apple.coreservices.quarantine-resolver"))',
    `(deny process-exec* ${NEVER_RUN.map((path) => `(literal ${quoted(path)})`).join(" ")})`,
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

/** The same command, run inside the sandbox, able to write only under `writable`. */
export function sandboxed(launch: Launch, network: Network, home = homedir(), writable: string[] = []): Launch {
  return { command: SANDBOX_EXEC, args: ["-p", sandboxProfile(network, home, writable), launch.command, ...launch.args] };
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
 * command itself. It may write in the throwaway home and in the directory it
 * is started in (the task's own folder), nowhere else.
 */
export function isolatedShellLine(launch: Launch, throwawayHome: string, extra: Record<string, string> = {}, useSandbox = sandboxAvailable()): string {
  const env = Object.entries(rivalEnv(throwawayHome, extra)).map(([key, value]) => `${key}=${shellQuoted(value)}`).join(" ");
  const command = [launch.command, ...launch.args].map(shellQuoted).join(" ");
  if (!useSandbox) return `/usr/bin/env -i ${env} ${command}`;
  // The working directory is only known when the line runs, so the shell fills it in.
  const profile = sandboxProfile({ kind: "none" }, homedir(), [throwawayHome], true);
  return `/usr/bin/env -i ${env} ${SANDBOX_EXEC} -D "${CWD_PARAM}=$(pwd -P)" -p ${shellQuoted(profile)} ${command}`;
}
