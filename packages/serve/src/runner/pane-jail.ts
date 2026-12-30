// EXPERIMENTAL (a pane): the jail a pane's CLI runs in on the runner, `agentrun-jail pane` (packages/serve/runas/jail/
// pane.go). A pane's CLI is a program of its own on the runner, beside the runner's process, its keys and other runs'
// folders, so it never runs as the runner does. The jail gives it:
//   - files: read and run beneath what `read` names (the CLI's own install), read and write beneath what `write` names
//     (its home, its working folder). Nothing else of the runner's disk.
//   - network: TCP connects to the `connect` ports alone (its model proxy, its environment's bridge, its MCP server, each
//     on the runner's loopback behind a key of its own), never a port below 1024 (the cloud's metadata service), only
//     the requested private listeners, no UDP, no DNS;
//   - environment: the names its driver gives it, values passed in the jail's own environment (never on its command line,
//     which /proc shows), the runner's own never;
//   - descriptors: its stdio, each a pipe of the runner's, never the runner's own;
//   - signals: to its own processes alone, held by the kernel: a uid of its own (tier A) or Landlock's signal scope (tier
//     B, Linux 6.12). The jail refuses to start a CLI where neither holds.
//
// Shared runners require a working tier for this CLI. Only an owner-only server may run without it when the host
// lacks support, keeping its assigned account if any and logging `pane_isolation: none` with the jail's words. Any other failure
// of the jail fails the pane. What holds either way: the CLI's environment is the driver's names alone, with none of the
// runner's keys in it, its stdio three pipes, and every method a client sends screened before the CLI sees it. Without
// the jail that is all: as the runner's user, the CLI can still read the runner's keys (its /proc environ, its files).
//
// A CLI that runs without the jail, whatever the reason (the host, or a CLI the jail can't hold: one that reads its own
// /proc under tier B alone), runs in the network-only jail where that holds (holdNetwork, `agentrun-jail pane
// --network-only`): its TCP to its own ports on loopback alone, so never the cloud's metadata service, another host or
// another service on the runner's loopback. Its files and signals stay open then. The log says which, after the why:
// `network: TCP to its own ports on loopback alone`, or `network: open: <why>`. A CLI that won't start without
// listening on loopback (agy's language server) names how many sockets it listens on (`listens`): the jail
// makes that many itself, which nothing can connect to, and answers the CLI's binds with them (`--listen`,
// pane_listen.go).
import { strictProcesses } from "../process-confinement.js";
import { servesOthers, type ServesOthersFacts } from "../serves-others.js";
import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, sep } from "node:path";

/** Where the image puts the jail (packages/serve/docker/Dockerfile): root's, no capabilities. */
export const PANE_JAIL = "/usr/local/bin/agentrun-jail";

/** The exit status the jail refuses with: it ran nothing (pane.go, exitRefused). */
export const JAIL_REFUSED = 126;

/** A CLI's network where the jail doesn't hold it: held by the network-only jail (`agentrun-jail pane --network-only`,
 *  its TCP to its own ports on loopback alone), or open, with why. */
export type PaneNetwork = { readonly held: true } | { readonly held: false; readonly why: string };

/** How a pane's CLI is confined on this runner: the jail's tier (A, a uid of its own; B, Landlock's signal scope; or
 *  both), with that uid under A as the jail named it, or none, with why, and its network once asked (holdNetwork). */
export type PaneIsolation =
  | { readonly tier: "A" | "A+B"; readonly uid: number; readonly tcp?: "loopback" | "port" }
  | { readonly tier: "B"; readonly uid?: never; readonly tcp?: "loopback" | "port" }
  | { readonly tier: "none"; readonly uid?: never; readonly why: string; readonly network?: PaneNetwork };

/** Check the tier the CLI can actually use. A dedicated account or a network rule alone does not confine files.
 *  Return whether the launch must require loopback. Read the server's current facts on every start, including later terminals of an existing pane. */
export async function checkPaneFiles(isolation: PaneIsolation, serverFacts: (() => ServesOthersFacts) | undefined): Promise<boolean> {
  if (!(await requiresPaneJail(serverFacts))) return false;
  if (isolation.tier !== "none" && isolation.tcp === "loopback") return true;
  if (isolation.tier === "none") throw new Error("This pane needs filesystem isolation. Use a runner with a working agentrun-jail for this CLI.");
  throw new Error("This pane needs loopback confinement. Use a runner with the current agentrun-jail and socket listener support.");
}

export async function requiresPaneJail(serverFacts: (() => ServesOthersFacts) | undefined): Promise<boolean> {
  const facts = serverFacts?.();
  return strictProcesses() || !facts || await servesOthers(facts);
}

/** The line a runner logs for a pane's isolation. */
export const paneIsolationLine = (isolation: PaneIsolation): string => {
  if (isolation.tier !== "none") return `pane_isolation: ${isolation.tier}; network: ${isolation.tcp ?? "unknown"}`;
  const network = isolation.network && `; network: ${isolation.network.held ? "TCP to its own ports on loopback alone" : `open: ${isolation.network.why}`}`;
  return `pane_isolation: none (${isolation.why}${network ?? ""})`;
};

/** Whether `isolation` starts the CLI as the jail's child: in the jail at a tier, or in the network-only jail. */
export const inJail = (isolation: PaneIsolation): boolean => isolation.tier !== "none" || isolation.network?.held === true;

/** A runner slot held for the whole CLI session, including its version probe. */
export type PaneAccount = { readonly helper: string; readonly slot: number; readonly uid: number; kill(): Promise<void> };

/** A CLI to start in a pane's jail: its program and arguments, its working folder, its whole environment, and what the
 *  jail lets it reach. */
export type PaneJailed = {
  readonly requireLoopback?: boolean;
  readonly account?: PaneAccount;
  readonly terminalSession?: string;
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly read: readonly string[];
  readonly write: readonly string[];
  readonly connect: readonly number[];
  /** How many listening sockets the jail makes for it (`--listen`): its binds of 127.0.0.1
   *  are answered with them, and nothing can connect to them. */
  readonly listens?: number;
  /** More of the jail's flags for it, as they are (its limits). */
  readonly flags?: readonly string[];
  /** A fourth stdio, this process's `ipc`: the descriptor `--serve 3` names (harness-opencode/host/egress.ts). */
  readonly door?: boolean;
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
 *  name is kept by name alone: its value is in the jail's environment, never on its command line. `networkOnly`: the
 *  network-only jail omits file rules. Both modes make the CLI's requested listening sockets. A dedicated
 *  launch carries the uid from the successful version probe. */
export function paneJailArgs(cli: PaneJailed, parent = process.pid, networkOnly = false, uid?: number): string[] {
  const args = networkOnly ? ["pane", "--network-only", "--parent", String(parent)] : ["pane", "--parent", String(parent)];
  if (cli.terminalSession && uid !== undefined && !networkOnly) args.splice(1, 0, "--terminal-session", cli.terminalSession);
  if (uid !== undefined) args.push("--pane-uid", String(uid));
  if (cli.requireLoopback) args.push("--require-loopback");
  if (cli.listens) args.push("--listen", String(cli.listens));
  if (cli.flags) args.push(...cli.flags);
  for (const path of networkOnly ? [] : new Set(cli.read)) args.push("--read", path);
  for (const path of networkOnly ? [] : new Set(cli.write)) args.push("--write", path);
  for (const port of new Set(cli.connect)) {
    if (!Number.isInteger(port) || port < 1024 || port > 65_535) throw new Error(`A pane's CLI connects only to ports 1024 and above (the jail refuses the rest), and this one needs ${port}.`);
    args.push("--connect", String(port));
  }
  for (const name of Object.keys(cli.env)) args.push("--keep-env", name);
  args.push("--", cli.program, ...cli.args);
  return args;
}

/** Starts `cli` in its jail (`jail`, the image's by default), its stdio three pipes of this process's, its environment
 *  the driver's alone. */
export function spawnPaneJailed(cli: PaneJailed, jail = PANE_JAIL, networkOnly = false, uid?: number): ChildProcess {
  const expected = networkOnly ? undefined : cli.account?.uid ?? uid;
  return startProgram(cli, jail, paneJailArgs(cli, process.pid, networkOnly, expected));
}

// runas execs the program in place, preserving the jail's parent and the runner's pipes.
// Even on a kernel that only supports the network rules, keep the same account.
function startProgram(cli: PaneJailed, file: string, args: readonly string[]): ChildProcess {
  const opts = { cwd: cli.cwd, env: { ...cli.env }, stdio: cli.door ? ["pipe" as const, "pipe" as const, "pipe" as const, "ipc" as const] : "pipe" as const };
  if (!cli.account) return spawn(file, args, opts);
  const { helper, slot } = cli.account;
  return spawn(helper, ["run", String(slot), "--", file, ...args], opts);
}

/** The jail's refusal, when a jailed CLI's end was one: its status JAIL_REFUSED and its own last words that nothing ran.
 *  Then those words. */
export function jailRefusal(code: number | null, stderr: string): string | undefined {
  if (code !== JAIL_REFUSED) return undefined;
  const refusal = stderr.split("\n").filter((line) => line.startsWith("agentrun-jail:")).findLast((line) => line.endsWith("nothing ran"));
  return refusal?.slice("agentrun-jail:".length).trim().slice(0, 600);
}

/** How long the jail's probe may take before it fails the pane. */
const PROBE_MS = 15_000;

/** The jail's refusals that say what the host can't give a pane, the only ones a pane runs without the jail for: no
 *  Landlock, Landlock below ABI 4 (its TCP rules), neither tier's signal confinement (pane.go landlockABI, netGate,
 *  signalGate), and a server running as root, or root's group (refuseRoot: uid or gid 0, or ids that
 *  disagree), whose CLI would be root's in the jail or out of it. */
const HOST_CANT = [/^gate: Landlock is not available here\b/, /^gate: a pane's network is held by Landlock's TCP rules\b/, /^gate: a pane's CLI must signal its own processes and no other\b/, /^user: /];

// Older helpers accept --listen in network-only mode. A current helper can also report a
// missing kernel capability before launching anything. In either case holdNetwork still
// probes with the requested listeners. A failure creating the actual listeners is fatal.
const LISTEN_CANT = [
  /^--listen needs --network-only: a pane at a tier takes no listening socket; nothing ran$/,
  /^gate: listening sockets require loopback confinement: (?:the sockets' listener|a socket held to loopback): (?:EBUSY|EINVAL|EPERM|EACCES|ENOSYS|ENODEV|ENOPROTOOPT|EAFNOSUPPORT): /,
  /^gate: a listener no peer connects to: TCP_MD5SIG_EXT: (?:ENOPROTOOPT|EINVAL|EPERM|EACCES|ENOSYS): /,
];

/** What a probe of the jail ended with: no jail at all (ENOENT), or its status and the last of its words. Rejects, with
 *  the words that fail the pane, for a jail that can't be run or gave no answer in PROBE_MS. */
type ProbeEnd = { readonly missing: true } | { readonly missing: false; readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly head: string; readonly said: string };

function probeJail(jail: string, probe: PaneProbe, networkOnly: boolean): Promise<ProbeEnd> {
  return new Promise((resolve, reject) => {
    const failed = (words: string) => reject(new Error(`the pane's jail (${jail}) failed its probe, so the pane doesn't run: ${words}`));
    let head = "";
    let said = "";
    let child: ChildProcess;
    try {
      // With an account, spawn reports errors for the helper itself. Check the installed
      // jail path separately. A broken symlink or an installed jail that fails is fatal.
      if (probe.account && isAbsolute(jail) && !lstatSync(jail, { throwIfNoEntry: false })) return resolve({ missing: true });
      child = spawnPaneJailed({ env: {}, ...probe, ...(networkOnly ? { read: [] } : {}), write: [], connect: [] }, jail, networkOnly);
    } catch (error) {
      return failed((error as Error).message);
    }
    const timer = setTimeout(() => {
      if (probe.account) void probe.account.kill();
      else child.kill("SIGKILL");
      failed(`no answer in ${PROBE_MS / 1000} s`);
    }, PROBE_MS);
    timer.unref();
    child.stdin?.end();
    child.stdout?.resume();
    // Keep the gate at the start even when the CLI prints more than the diagnostic tail.
    child.stderr?.on("data", (d: Buffer) => {
      const words = d.toString();
      if (head.length < 8000) head = (head + words).slice(0, 8000);
      said = (said + words).slice(-8000);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ENOENT" && !probe.account) resolve({ missing: true });
      else failed(error.message);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ missing: false, code, signal, head, said });
    });
  });
}

/** What a probe asks the jail to run: the CLI's own binary, asked its version, with its install to read and the PATH it
 *  starts with. */
type PaneProbe = Pick<PaneJailed, "requireLoopback" | "account" | "terminalSession" | "program" | "args" | "cwd" | "read" | "listens" | "flags" | "door"> & { readonly env?: PaneJailed["env"] };

const lastWords = (said: string) => said.trim().split("\n").at(-1)?.slice(0, 300) ?? "";

/** Whether the jail holds on this runner for `probe` (the CLI's own binary, asked its version, with its install to read
 *  and the PATH it starts with): the jail's tier from its own words; none, with why, where the host can't give a pane
 *  the jail (no jail installed, a host limit, or missing listener support). Rejects for anything else (another refusal, a jail
 *  that can't be run, a crash, a probe that didn't exit 0, even after its tier was said, no tier said, no answer in
 *  PROBE_MS): the pane fails then, never runs without the jail. */
export async function paneIsolation(jail: string, probe: PaneProbe): Promise<PaneIsolation> {
  const failed = (words: string) => new Error(`the pane's jail (${jail}) failed its probe, so the pane doesn't run: ${words}`);
  const end = await probeJail(jail, probe, false);
  if (end.missing) return { tier: "none", why: `no jail at ${jail} (ENOENT)` };
  const { code, signal, said } = end;
  const refused = jailRefusal(code, said);
  if (refused) {
    const unsupported = HOST_CANT.some((fact) => fact.test(refused)) || (probe.listens && LISTEN_CANT.some((fact) => fact.test(refused)));
    if (unsupported && !/^agentrun-jail: (?:pane|gate): tier (?:A|B)/m.test(end.head)) return { tier: "none", why: refused };
    throw failed(refused);
  }
  // The jail says its tier at its gate, before the probe runs: a tier counts only from a probe that then ended well.
  if (code !== 0 || signal !== null) throw failed(`its probe ended with ${code !== null ? `exit ${code}` : signal}: ${lastWords(said)}`);
  const gate = /^agentrun-jail: (?:pane|gate): tier (A\+B|A|B)\b.*$/m.exec(end.head);
  const tier = gate?.[1];
  const rule = gate?.[0] ?? "";
  const network = /; network: TCP held to loopback(?:;|$)/.test(rule) ? { tcp: "loopback" as const }
    : rule.includes("; network: TCP by port, any address:") ? { tcp: "port" as const } : {};
  if (tier === "B") {
    if (probe.account) throw failed("the gate did not confirm the assigned account");
    return { tier, ...network };
  }
  if (gate && (tier === "A" || tier === "A+B")) {
    // Each subsequent launch uses this account, as does the PTY proxy.
    const uid = Number(/: a uid of its own \(([1-9]\d*)[),]/.exec(gate[0])?.[1]);
    if (!Number.isSafeInteger(uid) || uid >= 0xffff_ffff) throw failed("the gate named no valid dedicated uid");
    if (probe.account && uid !== probe.account.uid) throw failed("the gate named a different account");
    return { tier, uid, ...network };
  }
  throw failed(`it named no tier (${code ?? signal}): ${lastWords(said)}`);
}

/** The network-only jail's refusals that say what the host can't give it, the only ones a CLI's network is left open
 *  for: no listener, Yama's ptrace scope, no pidfd_getfd (pane_network.go connectGate, the gate's "can't be held
 *  here"), and a server running as root, or root's group (refuseRoot). */
const NETWORK_CANT = [/^gate: a network-only pane's network can't be held here\b/, /^user: /];

/** Whether the network-only jail (`agentrun-jail pane --network-only`) holds `probe`'s network on this runner, for a CLI
 *  that runs without the jail: held where its gate says "network only"; open, with why, where the host can't give it
 *  (no jail installed, or one of NETWORK_CANT's refusals). Rejects for anything else, as paneIsolation does: the pane
 *  fails then. */
export async function paneNetwork(jail: string, probe: PaneProbe): Promise<PaneNetwork> {
  const failed = (words: string) => new Error(`the pane's network-only jail (${jail}) failed its probe, so the pane doesn't run: ${words}`);
  const end = await probeJail(jail, probe, true);
  if (end.missing) return { held: false, why: `no jail at ${jail} (ENOENT)` };
  const { code, signal, said } = end;
  const refused = jailRefusal(code, said);
  if (refused) {
    if (NETWORK_CANT.some((fact) => fact.test(refused))) return { held: false, why: refused };
    throw failed(refused);
  }
  if (code !== 0 || signal !== null) throw failed(`its probe ended with ${code !== null ? `exit ${code}` : signal}: ${lastWords(said)}`);
  if (said.split("\n").some((line) => line.startsWith("agentrun-jail: pane: network only:"))) return { held: true };
  throw failed(`it never said its network is held (${code ?? signal}): ${lastWords(said)}`);
}

/** `isolation` with its network, for a CLI that runs without the jail: held by the network-only jail where it holds
 *  (paneNetwork, its listening sockets too where `probe` names them), else open with why. A CLI in the jail at a tier is
 *  returned as it is. */
export async function holdNetwork(isolation: PaneIsolation, jail: string, probe: PaneProbe): Promise<PaneIsolation> {
  if (isolation.tier !== "none" || isolation.network) return isolation;
  return { ...isolation, network: await paneNetwork(jail, probe) };
}

/** Starts `cli` as `isolation` says: in its jail; with none, in the network-only jail where that holds its network, or
 *  on its own; with the same environment (the driver's names alone) and the same three pipes either way. */
export function spawnPane(cli: PaneJailed, isolation: PaneIsolation, jail = PANE_JAIL): ChildProcess {
  if (isolation.tier !== "none") return spawnPaneJailed(cli, jail, false, isolation.uid);
  if (isolation.network?.held) return spawnPaneJailed(cli, jail, true);
  return startProgram(cli, cli.program, cli.args);
}

/** How long jailedProcessOf looks for the jail's CLI before it gives up. */
const CHILD_WAIT_MS = 15_000;

/** The parent pid of `pid`, from /proc/<pid>/stat, or undefined once it is gone. The command name (field 2) may hold
 *  spaces and parentheses, so the fields are read after its last `)`. */
async function parentOf(pid: number): Promise<{ ppid: number; start: number } | undefined> {
  try {
    const after = (await readFile(`/proc/${pid}/stat`, "utf8")).split(") ").at(-1)!.split(" ");
    return { ppid: Number(after[1]), start: Number(after[19]) };
  } catch {
    return undefined;
  }
}

/** The children of `pid` now: from each of its threads' children lists (a Go program forks from any thread), else, where
 *  the kernel keeps none, from every process's parent. */
async function childrenOf(pid: number): Promise<number[]> {
  try {
    const threads = await readdir(`/proc/${pid}/task`);
    const lists = await Promise.all(threads.map((tid) => readFile(`/proc/${pid}/task/${tid}/children`, "utf8")));
    return lists.flatMap((list) => list.split(" ").filter(Boolean).map(Number));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return [];
    const all = (await readdir("/proc").catch(() => [] as string[])).filter((name) => /^\d+$/.test(name)).map(Number);
    const parents = await Promise.all(all.map(async (each) => [each, (await parentOf(each))?.ppid] as const));
    return parents.filter(([, ppid]) => ppid === pid).map(([each]) => each);
  }
}

/** A process's command line as /proc has it, or undefined once it is gone (a zombie's reads empty). */
async function cmdlineOf(pid: number): Promise<string | undefined> {
  const line = await readFile(`/proc/${pid}/cmdline`, "latin1").catch(() => "");
  return line === "" ? undefined : line;
}

/** The CLI a pane's jail (`jail`, its pid) started: the child the jail forks and then runs the CLI in (pane.go
 *  startPaneChild: the same pid from the fork on, `agentrun-jail pane-child` from its first exec). Looked for until it
 *  shows, the jail ends, or CHILD_WAIT_MS pass (undefined then). Never a fork of the jail that runs the jail's own
 *  command line, exec'd nothing: the jail forks such a child before the CLI's to count its uid's tasks (layers.go
 *  kernelTasks), and admitting it would leave the CLI refused. Of the rest, the earliest started, since any later one
 *  is a process the CLI left behind that the jail took in (it reaps the pane's orphans). */
export async function jailedProcessOf(jail: number, waitMs = CHILD_WAIT_MS): Promise<number | undefined> {
  const end = Date.now() + waitMs;
  for (let pause = 2; ; pause = Math.min(pause * 2, 50)) {
    // Read again each time: a terminal's host may hand over the jail's pid before its exec, while it still runs the
    // host's own command line. Read before and after its children, and the look counts only if the two agree: the jail
    // execs once, so then every child read in between was forked from the jail's own command line or from none.
    const own = await cmdlineOf(jail);
    const children = await childrenOf(jail);
    const lines = await Promise.all(children.map(async (pid) => [pid, await cmdlineOf(pid)] as const));
    const same = own !== undefined && (await cmdlineOf(jail)) === own;
    const ran = same ? lines.filter(([, line]) => line !== undefined && line !== own).map(([pid]) => pid) : [];
    if (ran.length > 0) {
      const started = await Promise.all(ran.map(async (pid) => [pid, (await parentOf(pid))?.start ?? Number.POSITIVE_INFINITY] as const));
      return started.reduce((first, each) => (each[1] < first[1] ? each : first))[0];
    }
    if ((await parentOf(jail)) === undefined || Date.now() >= end) return undefined;
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}
