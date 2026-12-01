// OpenCode's project root, laid at its working directory for one drive. Written for AgentRun.
//
// The pinned build (1.19.5) reads config from every folder between its working directory and its project's root, whatever
// OPENCODE_DISABLE_PROJECT_CONFIG says: its v2 loader (core/src/config.ts) walks up for `.opencode/` and
// `opencode.json(c)`, and imports into its own process every plugin they name or hold (core/src/config/plugin/external.ts:
// `.opencode/{plugin,plugins}/*.{js,ts}`, and each `plugin` entry, a file or an npm package it fetches). The same walk
// gives it agents, commands, skills, references, providers and permission rules. Its project root is the top of the git
// repository holding its working directory (the nearest `.git` above it, core/src/git.ts), and "/" when there is none
// (core/src/project.ts), so with no repository it reads every folder up to "/".
//
// So each drive lays an empty repository of its own at the working directory, checks with git, as OpenCode will ask it,
// that the working directory is its top, and takes it away when the drive ends: OpenCode's project is the working
// directory, and no folder above it is read.
//
// Two drives can hold one working directory at once: a run's working directory is its scratch folder, the same for every
// claim of the run (runner/cli-run-spec.ts), and a runner that lost its claim (its process stalled past the lease, or a
// drain that gave a loop up) can still be ending its drive when another runner on the same data directory takes the run
// over. So the repository is the drive's lock on the folder. It is laid whole under a name of its own and renamed into
// place, which only one drive can do; its mark names the drive that laid it (a random id, its process, and when); a drive
// takes away only the repository its own mark names; and a drive that finds one a running drive holds waits for it to
// end, then refuses: a running drive's repository is never removed by another. One whose drive is gone (its process ended,
// or a drive of this process that never took it away) is laid fresh. A drive whose repository goes away while it runs, for
// any reason, is stopped at once (watchProjectRoot).
//
// Not a working directory of each drive's own: the run's scratch folder is what the run's file tools take as an alias of
// the run's folder (runner/cli-run-spec.ts runTools `aliases`), so a path the model builds from OpenCode's working
// directory lands in the run's folder; a folder of the drive's own would be outside that alias.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type FSWatcher, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confined, type ConfineChild } from "./host/server.js";

/** The first line of the repository's `description`: how a drive knows a `.git` is one a drive laid. The drive that laid
 *  it follows on the next line (its RootOwner, as JSON). */
export const ROOT_MARK = "AgentRun: OpenCode's project root, laid for one drive\n";

/** How long a drive waits for another running drive that holds its working directory before it refuses. A drive whose
 *  claim was lost is stopped by its runner and ends in seconds. */
export const HOLD_WAIT_MS = 60_000;
const HOLD_POLL_MS = 200;
/** How often a running drive reads its repository again, beside the folder's watch (a watch can miss an event). */
const WATCH_POLL_MS = 1_000;
/** How long git may take to answer the check. */
const CHECK_MS = 30_000;

/** The drive a repository was laid for. */
export interface RootOwner {
  readonly id: string;
  readonly pid: number;
  /** When it was laid (ISO). */
  readonly started: string;
}

/** The ids of this process's drives that hold a repository now. */
const held = new Set<string>();

/** A new drive's owner. */
export function rootOwner(): RootOwner {
  return { id: randomUUID(), pid: process.pid, started: new Date().toISOString() };
}

/** `git` as it is: absent; not one a drive laid (a link, a file, a folder without the mark); or laid, with the owner its
 *  mark names (none when that line does not read as one). */
function found(git: string): "absent" | "foreign" | { owner?: RootOwner } {
  let folder: boolean;
  try {
    folder = lstatSync(git).isDirectory();
  } catch {
    return "absent";
  }
  if (!folder) return "foreign";
  let text: string;
  try {
    text = readFileSync(join(git, "description"), "utf8");
  } catch {
    return "foreign";
  }
  if (!text.startsWith(ROOT_MARK)) return "foreign";
  try {
    const owner = JSON.parse(text.slice(ROOT_MARK.length)) as RootOwner;
    if (typeof owner?.id === "string" && Number.isInteger(owner.pid) && owner.pid > 0 && typeof owner.started === "string") return { owner };
  } catch {}
  return {};
}

/** Whether the drive `owner` names still runs, read without /proc: one of this process's drives that holds its
 *  repository, or a process of another's that is still there (signal 0: ESRCH says it is gone; EPERM, another user's
 *  process, is there). A process id another process took after the drive's process died reads as running: the drive
 *  waits and refuses, and never takes that repository. */
function running(owner: RootOwner): boolean {
  if (owner.pid === process.pid) return held.has(owner.id);
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** `owner`'s repository laid whole under a name of its own in `dir`, then renamed to `git`. False when another drive's
 *  got there first. */
function place(dir: string, git: string, owner: RootOwner): boolean {
  const laying = join(dir, `.git-${owner.id}`);
  mkdirSync(laying, { mode: 0o700 });
  try {
    writeFileSync(join(laying, "description"), `${ROOT_MARK}${JSON.stringify(owner)}\n`, { mode: 0o600 });
    mkdirSync(join(laying, "objects"), { mode: 0o700 });
    mkdirSync(join(laying, "refs"), { mode: 0o700 });
    writeFileSync(join(laying, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
    renameSync(laying, git);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR") return false;
    throw error;
  } finally {
    rmSync(laying, { recursive: true, force: true });
  }
}

/** Lay `owner`'s empty repository at `dir`. One whose drive is gone (its process killed before the drive's end) is laid
 *  fresh. One a running drive holds is waited on, up to `waitMs`, then refused: two drives would share one project root,
 *  and the first to end would take it from the other. Any other `.git` there is never touched, and the drive does not
 *  start: OpenCode would read config from that repository's top down. The drive's stop ends the wait with its reason. */
export async function layProjectRoot(dir: string, owner: RootOwner, signal: AbortSignal, waitMs = HOLD_WAIT_MS): Promise<void> {
  const git = join(dir, ".git");
  const until = Date.now() + waitMs;
  for (;;) {
    signal.throwIfAborted();
    const there = found(git);
    if (there === "absent") {
      if (place(dir, git, owner)) {
        held.add(owner.id);
        return;
      }
      continue;
    }
    if (there === "foreign") throw new Error(`opencode: ${git} is there and no drive laid it: OpenCode's project would be that repository, and it reads config from its top down`);
    const other = there.owner;
    if (!other || !running(other)) {
      rmSync(git, { recursive: true, force: true });
      continue;
    }
    if (Date.now() >= until) {
      throw new Error(`opencode: ${git} is held by another drive that still runs (process ${other.pid}, since ${other.started}), which did not end within ${Math.round(waitMs / 1000)} s: two drives in one working directory would share one project root`);
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, HOLD_POLL_MS);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

/** Take away `owner`'s repository at `dir`; anything else there, another drive's repository among it, stays. */
export function clearProjectRoot(dir: string, owner: RootOwner): void {
  const git = join(dir, ".git");
  try {
    const there = found(git);
    if (typeof there === "object" && there.owner?.id === owner.id) rmSync(git, { recursive: true, force: true });
  } finally {
    held.delete(owner.id);
  }
}

/** Watch `owner`'s repository at `dir` while the drive runs: `lost` is called once, at once, when it is no longer there as
 *  the drive laid it (taken away, replaced, its mark changed). The pinned build resolves a location's project once, at
 *  its first request, and keeps it; but a location first asked after the repository went (its v2 `/api/*` routes, with no
 *  directory) is resolved from a folder above, and that folder's plugins run in OpenCode's process. So the drive does not
 *  run on: `lost` stops it. The folder is watched, and read again each second too. Returns the watch's end. */
export function watchProjectRoot(dir: string, owner: RootOwner, lost: (why: string) => void): () => void {
  const git = join(dir, ".git");
  let ended = false;
  let watcher: FSWatcher | undefined;
  const end = () => {
    ended = true;
    clearInterval(timer);
    watcher?.close();
  };
  const check = () => {
    if (ended) return;
    const there = found(git);
    if (typeof there === "object" && there.owner?.id === owner.id) return;
    end();
    lost(`${git}, the drive's project root, is ${there === "absent" ? "gone" : "no longer the repository the drive laid"}`);
  };
  const timer = setInterval(check, WATCH_POLL_MS);
  timer.unref();
  try {
    watcher = watch(dir, check);
    watcher.on("error", check);
  } catch {
    // No watch on this folder: the poll alone.
  }
  check();
  return end;
}

/** Refuse the drive unless git, run as OpenCode will run it (its environment, under the host's confinement), says `dir`
 *  is its repository's top: with no git, or one that refuses the folder, OpenCode's project would be "/". The drive's
 *  stop kills git's process group (the confinement's processes with it), and the check throws the stop's reason. */
export async function checkProjectRoot(dir: string, env: Record<string, string>, confine: ConfineChild | undefined, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const run = confined({ command: "git", args: ["rev-parse", "--show-toplevel"] }, confine);
  const top = await new Promise<string | Error>((resolve) => {
    const child = spawn(run.command, run.args, { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let late = false;
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => void (stdout += chunk));
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => void (stderr = (stderr + chunk).slice(-2_000)));
    const kill = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* gone */ }
      }
    };
    const timer = setTimeout(() => {
      late = true;
      kill();
    }, CHECK_MS);
    signal.addEventListener("abort", kill, { once: true });
    const settle = (result: string | Error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
      resolve(result);
    };
    child.once("error", (error) => settle(error));
    child.once("close", (code, killedBy) => {
      if (late) settle(new Error(`git did not answer within ${CHECK_MS / 1000} s`));
      else settle(code === 0 ? stdout.trim() : new Error(stderr.trim() || `git ended with ${killedBy ?? `code ${code}`}`));
    });
  });
  signal.throwIfAborted();
  const real = realpathSync(dir);
  if (top instanceof Error || top !== real) {
    throw new Error(`opencode: git does not take ${real} as its repository's top (${top instanceof Error ? top.message : top}), so OpenCode would read config from every folder above it: the drive needs git on PATH`);
  }
}
