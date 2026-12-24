// A harness's own process (its CLI, its app-server) dies with the process that started it. Written for AgentRun.
//
// A session machine starts that process detached, in its own process group, so its group kill (abort, close) ends it
// and everything it started. A SIGKILLed host runs no close, and a detached child outlives it: reparented, it sleeps on
// (the pinned Claude Agent CLI does not exit when its stdin closes), one more per crash. So the child is started with a
// watch on its parent:
//  - Linux with util-linux setpriv and a /bin/sh that proves inert (shellIsInert):
//    `setpriv --pdeathsig KILL -- /bin/sh -c <check> sh <host pid>` in front of it.
//    setpriv sets the parent-death signal and execs the shell in place, which execs the child in place (the same pid,
//    still the host's direct child), so the kernel sends it SIGKILL the moment the host's spawning thread exits: libuv
//    spawns from the event loop's thread, the main one, so a worker thread's exit does not trigger it. The signal
//    survives both execs, as neither is set-user-ID. setpriv sets the signal only once it has started, and a host that
//    died before then sends none: so the shell, started after the signal was set, runs the child only while its parent
//    is still the host (PARENT_CHECK), as the shim does, and else exits 1 having run nothing.
//  - elsewhere (macOS, or no setpriv): `node parent-watch.js <host pid> -- <child>`, a shim that runs the child and
//    kills it when the shim is reparented, checked four times a second. A host's kill of the shim alone (SIGKILL)
//    leaves the child running, so a host that ends its child that way asks for `termGraceMs`: the shim kills a child
//    that outlasts a TERM it passed on, that long later. A host that kills the whole group (a session machine) asks for
//    none: its SIGKILL reaches the child itself.
//    The shim is a node, so Node's start-up variables meant for the child (NODE_OPTIONS, NODE_PATH: SHIM_NODE_ENV) would
//    act on it first: the host spawns it with them moved aside (watchedEnv) and it hands them back to the child.
// The watch goes INSIDE the host's confinement (the machine applies its confine prefix to the watched command): the
// kernel clears a parent-death signal when credentials change, so it is set after any switch of user the prefix makes.
// The prefix must exec in place (setpriv): under one that forks, the watch's parent is the prefix's process, not the
// host, and both the check and the shim exit 1 having run nothing.
// The child's environment is the machine's: the watch adds nothing to it.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** A command and its arguments. */
export interface LaunchCommand {
  command: string;
  args: string[];
}

/** How a child is tied to its parent: the kernel's parent-death signal, or the shim that watches. */
export type ParentWatch = "pdeathsig" | "shim";

/** The util-linux setpriv that sets the parent-death signal. */
export const SETPRIV = "/usr/bin/setpriv";

/** The shell that re-checks the parent once setpriv has set the parent-death signal, then execs the child in place. */
export const PARENT_CHECK_SHELL = "/bin/sh";

/** Run by PARENT_CHECK_SHELL with the host's pid as $1 and the child after it: the child runs only while the shell's
 *  parent is the host. Its parent is read as the shell starts, after setpriv set the signal: a host that died since sent
 *  the signal; one that died before is no longer the parent. `[`, `exit` and `unset` are the shell's own, so nothing is
 *  forked. The shell exports PWD whatever it was given, so PWD is unset before the exec: the child's environment is the
 *  one it was spawned with (a PWD in it would be dropped; no machine's allowlist has one). /bin/sh is dash where this
 *  watch is picked (Debian's and Ubuntu's, and the serve image asserts it): dash, run with -c, reads no startup file
 *  (ENV, BASH_ENV), expands no prompt and imports no functions, so nothing in the child's environment runs before the
 *  exec. A bash as /bin/sh would honor SHELLOPTS (xtrace expands PS4) and could read BASH_ENV, so parentWatchHere
 *  picks this watch only where the shell proves inert (shellIsInert), and the shim elsewhere. Its limits: a variable whose name is not a shell identifier (`A-B`,
 *  `a.b`) is not passed on, and PWD, IFS, OPTIND and PPID reach the child as the shell sets them. A recipe that names
 *  either is refused (ENV_NAME, SHELL_ENV) and no machine's allowlist has one, so neither is ever dropped silently. */
export const PARENT_CHECK = '[ "$PPID" = "$1" ] || exit 1; shift; unset PWD; exec "$@"';

/** The shim, run with this process's node where setpriv cannot be. */
export const PARENT_WATCH_SHIM = fileURLToPath(new URL("./parent-watch.js", import.meta.url));

/** The variables Node acts on as it starts, before the shim's own code: a value meant for the child (a proxy's
 *  NODE_OPTIONS) would load or run in the shim, or stop it starting. The shim is started without them (watchedEnv) and
 *  hands each back to its child under its own name. */
export const SHIM_NODE_ENV: readonly string[] = Object.freeze(["NODE_OPTIONS", "NODE_PATH"]);

/** The prefix a SHIM_NODE_ENV variable is kept under while the shim starts. */
export const SHIM_KEPT_PREFIX = "AGENTRUN_PARENT_WATCH_KEPT_";

/** The environment to spawn parentWatched's command with, for a child whose environment is `env` (`how`, default what
 *  this machine supports): under the parent-death signal, `env` as given, since nothing between the spawn and the child
 *  reads it; under the shim, `env` with SHIM_KEPT_PREFIX put once more in front of each SHIM_NODE_ENV name and each name
 *  that already starts with it. The shim takes one prefix off every name that has one (shimChildEnv), so the child gets
 *  every name and value as given, a name of its own under the prefix included, and Node starts the shim with none of
 *  SHIM_NODE_ENV. A record with no prototype, so a name such as `__proto__` stays a name. */
export function watchedEnv(env: Readonly<Record<string, string>>, how: ParentWatch = parentWatchHere()): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(env)) {
    const kept = how === "shim" && (SHIM_NODE_ENV.includes(name) || name.startsWith(SHIM_KEPT_PREFIX));
    out[kept ? SHIM_KEPT_PREFIX + name : name] = value;
  }
  return out;
}

/** The child's environment, from the shim's own (`env`, which watchedEnv made): one SHIM_KEPT_PREFIX taken off every name
 *  that starts with it, and every other name as it is. A record with no prototype, as watchedEnv's. */
export function shimChildEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    out[name.startsWith(SHIM_KEPT_PREFIX) ? name.slice(SHIM_KEPT_PREFIX.length) : name] = value;
  }
  return out;
}

/** Whether `shell` runs a `-c` script without acting on its environment, as PARENT_CHECK needs: run once with SHELLOPTS
 *  naming xtrace and ENV and BASH_ENV naming a file that does not exist, it must exit 0 having written nothing. dash
 *  ignores all three. A bash, under any name, imports SHELLOPTS and traces the script to stderr (expanding PS4, which a
 *  PS4 of `$(...)` would run), and one that reads BASH_ENV says the file is missing: either output is a refusal. */
export function shellIsInert(shell: string): boolean {
  const missing = "/nonexistent/agentrun-parent-check-probe";
  const probe = spawnSync(shell, ["-c", ":"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", SHELLOPTS: "xtrace", PS4: "+ ", ENV: missing, BASH_ENV: missing },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });
  return probe.status === 0 && probe.stdout === "" && probe.stderr === "";
}

/** The watch a machine whose check shell is `shell` supports: pdeathsig on Linux with a setpriv that has `--pdeathsig`
 *  and a `shell` that exists and proves inert (shellIsInert), else the shim. */
export function parentWatchFor(shell: string): ParentWatch {
  let pdeathsig = false;
  if (process.platform === "linux" && existsSync(SETPRIV) && existsSync(shell) && shellIsInert(shell)) {
    try {
      pdeathsig = execFileSync(SETPRIV, ["--help"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 5_000 }).includes("--pdeathsig");
    } catch {}
  }
  return pdeathsig ? "pdeathsig" : "shim";
}

let here: ParentWatch | undefined;
/** The watch this machine supports: parentWatchFor its check shell (PARENT_CHECK_SHELL). Read once. */
export function parentWatchHere(): ParentWatch {
  return (here ??= parentWatchFor(PARENT_CHECK_SHELL));
}

/** What a caller asks of the watch. `termGraceMs` (a positive whole number of milliseconds): under the shim, the child is
 *  killed (SIGKILL) when it outlasts a TERM the shim passed on by that long, for a host whose own later SIGKILL goes to
 *  the shim alone. With none, the shim passes a TERM on and nothing after it. The parent-death signal ignores it: setpriv
 *  execs the child in place, so the host's SIGKILL reaches the child itself. */
export interface ParentWatchOptions {
  termGraceMs?: number;
}

/** The longest grace the shim takes: a timer fires at once past it. */
export const MAX_TERM_GRACE_MS = 2_147_483_647;

/** `arg` (`--term-grace`'s value) as the shim reads it: a positive whole number of milliseconds a timer can wait, in
 *  digits; undefined for anything else. parentWatched reads a caller's grace by the same rule. */
export function termGraceOf(arg: string): number | undefined {
  return /^[1-9]\d*$/.test(arg) && Number(arg) <= MAX_TERM_GRACE_MS ? Number(arg) : undefined;
}

/** `child`, started so that it dies with this process (`how`, default what this machine supports). A `termGraceMs` the
 *  shim would refuse (termGraceOf) throws a RangeError here, whichever watch `how` is. */
export function parentWatched(child: Readonly<LaunchCommand>, how: ParentWatch = parentWatchHere(), options: Readonly<ParentWatchOptions> = {}): LaunchCommand {
  if (options.termGraceMs !== undefined && termGraceOf(String(options.termGraceMs)) === undefined) throw new RangeError(`termGraceMs must be a whole number of ms from 1 to ${MAX_TERM_GRACE_MS}, not ${options.termGraceMs}`);
  if (how === "pdeathsig") return { command: SETPRIV, args: ["--pdeathsig", "KILL", "--", PARENT_CHECK_SHELL, "-c", PARENT_CHECK, "sh", String(process.pid), child.command, ...child.args] };
  const grace = options.termGraceMs === undefined ? [] : ["--term-grace", String(options.termGraceMs)];
  return { command: process.execPath, args: [PARENT_WATCH_SHIM, String(process.pid), ...grace, "--", child.command, ...child.args] };
}

/** How long watchedProcessOf looks for the child the shim starts. */
const WATCHED_CHILD_WAIT_MS = 15_000;

/** The process that runs the command parentWatched started as `pid` under `how` (default what this machine supports):
 *  the one the model proxy pins (admitProcess). setpriv execs the command in place, so it is `pid` itself, given back
 *  as it came, at once. The shim forks the command, so it is the shim's one child, looked for until it shows, the
 *  shim ends, or `waitMs` pass (undefined then: nothing is pinned, and the command is refused as before). Pinning the
 *  shim instead would admit a process that never sends a request and refuse the one that does. The child is pinned
 *  by its start time, which an exec keeps, so a child found before its exec is the same pin after it. */
export function watchedProcessOf(pid: number, how: ParentWatch = parentWatchHere(), waitMs = WATCHED_CHILD_WAIT_MS): number | Promise<number | undefined> {
  return how === "pdeathsig" ? pid : shimChildOf(pid, waitMs);
}

/** The child of `parent` started as the program `file`, for a launcher that stays as its command's parent and forks
 *  helpers of its own beside it: looked for until one's command line starts with `file`, `parent` ends, or `waitMs` pass
 *  (undefined then). The command line, not the executable: a program its user may run and not read hides the latter. */
export async function childRunning(parent: number, file: string, waitMs = WATCHED_CHILD_WAIT_MS): Promise<number | undefined> {
  const end = Date.now() + waitMs;
  const first = await startOf(parent);
  if (!first) return undefined;
  for (let pause = 2; ; pause = Math.min(pause * 2, 50)) {
    for (const pid of await childrenOf(parent)) {
      if ((await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).startsWith(`${file}\0`)) return pid;
    }
    if ((await startOf(parent))?.start !== first.start || Date.now() >= end) return undefined;
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

/** The start time of `pid` (field 22 of /proc/<pid>/stat) and its parent, or undefined once it is gone. The command
 *  name (field 2) may hold spaces and parentheses, so the fields are read after its last `)`. */
async function startOf(pid: number): Promise<{ ppid: number; start: string } | undefined> {
  const text = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  const after = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return after[19] === undefined ? undefined : { ppid: Number(after[1]), start: after[19] };
}

/** The children of `pid` now: from each of its threads' children lists, else, where the kernel keeps none, from every
 *  process's parent. */
async function childrenOf(pid: number): Promise<number[]> {
  try {
    const threads = await readdir(`/proc/${pid}/task`);
    const lists = await Promise.all(threads.map((tid) => readFile(`/proc/${pid}/task/${tid}/children`, "utf8")));
    return lists.flatMap((list) => list.split(" ").filter(Boolean).map(Number));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !existsSync(`/proc/${pid}`)) return [];
    const all = (await readdir("/proc").catch(() => [] as string[])).filter((name) => /^\d+$/.test(name)).map(Number);
    const parents = await Promise.all(all.map(async (each) => [each, (await startOf(each))?.ppid] as const));
    return parents.filter(([, ppid]) => ppid === pid).map(([each]) => each);
  }
}

/** The shim `pid`'s child (watchedProcessOf). Only while `pid` is still the shim it was when first read: a pid reused by
 *  another process after the shim ended names nothing. */
async function shimChildOf(shim: number, waitMs: number): Promise<number | undefined> {
  const end = Date.now() + waitMs;
  const first = await startOf(shim);
  if (!first) return undefined;
  for (let pause = 2; ; pause = Math.min(pause * 2, 50)) {
    const children = await childrenOf(shim);
    if ((await startOf(shim))?.start !== first.start) return undefined;
    // The shim spawns one child and nothing else; the earliest started is it, should anything else ever show.
    const started = (await Promise.all(children.map(async (pid) => [pid, (await startOf(pid))?.start] as const)))
      .filter((each): each is readonly [number, string] => each[1] !== undefined);
    if (started.length > 0) return started.reduce((a, b) => (BigInt(b[1]) < BigInt(a[1]) ? b : a))[0];
    if (Date.now() >= end) return undefined;
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}
