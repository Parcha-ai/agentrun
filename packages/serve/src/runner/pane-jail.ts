// EXPERIMENTAL (a pane): the jail a pane's CLI runs in on the runner, `agentrun-jail pane` (packages/serve/runas/jail/
// pane.go). A pane's CLI is a program of its own on the runner, beside the runner's process, its keys and other runs'
// folders, so it never runs as the runner does. The jail gives it:
//   - files: read and run beneath what `read` names (the CLI's own install), read and write beneath what `write` names
//     (its home, its working folder). Nothing else of the runner's disk: no /usr, no /etc, no /proc;
//   - network: TCP connects to the `connect` ports alone (its model proxy, its environment's bridge, its MCP server, each
//     on the runner's loopback behind a key of its own), never a port below 1024 (the cloud's metadata service), no
//     listening socket, no UDP, no DNS;
//   - environment: the names its driver gives it, values passed in the jail's own environment (never on its command line,
//     which /proc shows), the runner's own never;
//   - descriptors: its stdio, each a pipe of the runner's, never the runner's own;
//   - signals: to its own processes alone, held by the kernel: a uid of its own (tier A) or Landlock's signal scope (tier
//     B, Linux 6.12). The jail refuses to start a CLI where neither holds.
//
// There is no switch to turn the jail off. A runner where it can't start, or that it refuses, refuses the pane with
// PANE_ISOLATION_UNAVAILABLE and the jail's own words.
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, sep } from "node:path";

/** Where the image puts the jail (packages/serve/docker/Dockerfile): root's, no capabilities. */
export const PANE_JAIL = "/usr/local/bin/agentrun-jail";

/** The error code of a pane refused because its CLI can't be jailed on this runner. */
export const PANE_ISOLATION_UNAVAILABLE = "pane_isolation_unavailable";

/** The exit status the jail refuses with: it ran nothing (pane.go, exitRefused). */
export const JAIL_REFUSED = 126;

/** A pane refused because its CLI can't be jailed here. Its words lead with its code: a run's summary is all a person
 *  sees of a failed pane. */
export class PaneIsolationUnavailable extends Error {
  readonly code = PANE_ISOLATION_UNAVAILABLE;
  constructor(words: string) {
    super(`${PANE_ISOLATION_UNAVAILABLE}: ${words}`);
  }
}

/** A CLI to start in a pane's jail: its program and arguments, its working folder, its whole environment, and what the
 *  jail lets it reach. */
export type PaneJailed = {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly read: readonly string[];
  readonly write: readonly string[];
  readonly connect: readonly number[];
};

/** The install a CLI's binary is part of: an npm package's vendored binary (`vendor/<target triple>/`) runs files beside
 *  it (Codex's ripgrep, its resources), so the package's folder, above `vendor/`; a binary in a package's own folders, that package (the folder
 *  under its last node_modules, a scoped package's two); else the binary's own folder. */
export function installOf(file: string): string {
  const real = realpathSync(file);
  const parts = real.split(sep);
  const vendor = parts.lastIndexOf("vendor");
  if (vendor > 1 && /^[a-z0-9_]+-[a-z0-9_]+-linux-[a-z0-9_]+$/.test(parts[vendor + 1] ?? "")) return parts.slice(0, vendor).join(sep);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0 || at + 1 >= parts.length - 1) return dirname(real);
  const depth = parts[at + 1]!.startsWith("@") ? 3 : 2;
  return at + depth < parts.length ? parts.slice(0, at + depth).join(sep) : dirname(real);
}

/** The port a loopback URL names: what a pane's CLI connects to. */
export function portOf(url: string): number {
  const parsed = new URL(url);
  const port = Number(parsed.port || (parsed.protocol === "https:" || parsed.protocol === "wss:" ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`no port in ${parsed.origin}`);
  return port;
}

/** The jail's arguments for `cli`, under `parent` (the process that starts it: the jail ends with it). Every environment
 *  name is kept by name alone: its value is in the jail's environment, never on its command line. */
export function paneJailArgs(cli: PaneJailed, parent = process.pid): string[] {
  const args = ["pane", "--parent", String(parent)];
  for (const path of new Set(cli.read)) args.push("--read", path);
  for (const path of new Set(cli.write)) args.push("--write", path);
  for (const port of new Set(cli.connect)) {
    if (!Number.isInteger(port) || port < 1024 || port > 65_535) throw new PaneIsolationUnavailable(`A pane's CLI connects only to ports 1024 and above (the jail refuses the rest), and this one needs ${port}.`);
    args.push("--connect", String(port));
  }
  for (const name of Object.keys(cli.env)) args.push("--keep-env", name);
  args.push("--", cli.program, ...cli.args);
  return args;
}

/** Starts `cli` in its jail (`jail`, the image's by default), its stdio three pipes of this process's, its environment
 *  the driver's alone. */
export function spawnPaneJailed(cli: PaneJailed, jail = PANE_JAIL): ChildProcess {
  return spawn(jail, paneJailArgs(cli), { cwd: cli.cwd, env: { ...cli.env }, stdio: ["pipe", "pipe", "pipe"] });
}

/** Whether a jailed CLI's end before it answered was the jail's refusal: its status JAIL_REFUSED and its own words that
 *  nothing ran. Then the pane's error, with the jail's last words. */
export function jailRefusal(code: number | null, stderr: string): PaneIsolationUnavailable | undefined {
  if (code !== JAIL_REFUSED) return undefined;
  const said = stderr.split("\n").filter((line) => line.startsWith("agentrun-jail:"));
  const refusal = said.findLast((line) => line.endsWith("nothing ran"));
  if (!refusal) return undefined;
  return new PaneIsolationUnavailable(`A pane's CLI runs in a jail of its own on the runner, and the jail refused to start it here: ${refusal.slice("agentrun-jail:".length).trim().slice(0, 600)}. It needs a uid of its own or Linux 6.12's Landlock signal scope (packages/serve/README.md, "A pane's jail").`);
}

/** The pane's error when the jail itself can't be started (not installed, not executable). */
export function jailMissing(error: NodeJS.ErrnoException, jail: string): PaneIsolationUnavailable | undefined {
  if (error.code !== "ENOENT" && error.code !== "EACCES") return undefined;
  return new PaneIsolationUnavailable(`A pane's CLI runs in a jail of its own on the runner, and the jail can't be started here (${jail}: ${error.code}). The server's image carries it (packages/serve/README.md, "A pane's jail").`);
}
