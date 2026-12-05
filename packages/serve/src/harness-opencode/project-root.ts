// OpenCode's working directory for one drive: a folder of the drive's own, OpenCode's project root. Written for AgentRun.
//
// The pinned build (1.19.5) reads config from every folder between its working directory and its project's root, whatever
// OPENCODE_DISABLE_PROJECT_CONFIG says: its v2 loader walks up for `.opencode/` and `opencode.json(c)` and stops at the
// project's root (core/src/config.ts:177-184), and imports into its own process every plugin they name or hold
// (core/src/config/plugin/external.ts: `.opencode/{plugin,plugins}/*.{js,ts}`, and each `plugin` entry). Its other walks,
// for instructions, skills and the v1 config's paths, stop there too (core/src/instruction-context.ts:42-50,
// opencode/src/skill/index.ts:197, opencode/src/config/paths.ts:16-34). That root is the top of the git repository found by
// walking up from the working directory for a `.git` (core/src/git.ts:184-200, core/src/project.ts:110-121), and "/" when
// there is none. Nothing else sets it: no switch or variable of the build's (core/src/flag/flag.ts) names a project root
// or stops a walk.
//
// So each drive runs OpenCode in a folder made for it alone (layProjectRoot): a fresh name no one else knows (mkdtemp,
// 0700) in the session's own folder, with an empty repository laid in it. OpenCode's project is that folder, and none of
// its walks reaches a folder above it. Nothing else is in the folder and no other drive or writer can name it, so its
// repository stays until the drive takes the folder away whole (removeProjectRoot). Each folder above it may be shared:
// every run's scratch folders are under one data folder, and its walk would pass them all with no repository there.
//
// Backstops, each refusing the drive: git, run as OpenCode will run it, must take the folder as its repository's top
// (checkProjectRoot); no folder above it may hold OpenCode config (refuseConfigAbove), so a fault in the above never
// loads a plant; and the folder must hold only its repository (onlyRepository), before OpenCode starts and again before
// the first prompt, when the drive also asks OpenCode itself which project it opened (harness.ts).
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { confined, type ConfineChild } from "./host/server.js";

/** What OpenCode reads config from in a folder (core/src/config.ts:142, :181). */
export const CONFIG_NAMES: readonly string[] = [".opencode", "opencode.json", "opencode.jsonc"];
/** How long git may take to answer the check. */
const CHECK_MS = 30_000;

/** A fresh folder of the drive's own in `parent` (its real path), with an empty repository laid in it. */
export function layProjectRoot(parent: string): string {
  const dir = realpathSync(mkdtempSync(join(parent, "opencode-cwd-")));
  const git = join(dir, ".git");
  mkdirSync(git, { mode: 0o700 });
  mkdirSync(join(git, "objects"), { mode: 0o700 });
  mkdirSync(join(git, "refs"), { mode: 0o700 });
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
  return dir;
}

/** Refuse the drive unless `dir` holds only its repository, a folder. */
export function onlyRepository(dir: string): void {
  const names = readdirSync(dir);
  const repository = names.length === 1 && names[0] === ".git" && lstatSync(join(dir, ".git")).isDirectory();
  if (!repository) throw new Error(`opencode: ${dir}, OpenCode's working directory for the drive, holds something the drive did not lay there (${names.join(", ")}), so OpenCode does not start in it`);
}

/** Refuse the drive when a folder above `dir`, up to "/", holds a `.opencode`, `opencode.json` or `opencode.jsonc` of any
 *  kind (a link too, never followed), in any case. Each folder's names are listed; one that cannot be listed is asked by
 *  lstat for the names as OpenCode looks them up, and anything but "not there" counts as there. */
export function refuseConfigAbove(dir: string): void {
  const wanted = new Set(CONFIG_NAMES);
  for (let at = dirname(dir); ; at = dirname(at)) {
    let held: string[];
    try {
      held = readdirSync(at).filter((name) => wanted.has(name.toLowerCase()));
    } catch {
      held = CONFIG_NAMES.filter((name) => {
        try {
          lstatSync(join(at, name));
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== "ENOENT";
        }
      });
    }
    if (held.length > 0) {
      throw new Error(`opencode: ${at} holds ${held.join(", ")}, OpenCode config in a folder above its working directory, so no OpenCode drive starts under it: take ${held.length === 1 ? "it" : "them"} away`);
    }
    if (dirname(at) === at) return;
  }
}

/** Take away the drive's folder whole; a link in it is removed, never followed. */
export function removeProjectRoot(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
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
