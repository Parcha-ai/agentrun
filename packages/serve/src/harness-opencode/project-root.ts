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
import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confined, type ConfineChild } from "./host/server.js";

/** What the repository's `description` holds: how a drive knows a `.git` is one a drive laid. */
export const ROOT_MARK = "AgentRun: OpenCode's project root, laid for one drive\n";

/** Whether `<dir>/.git` is a repository a drive laid (a folder, not a link, with the mark). */
function laid(git: string): boolean {
  try {
    if (!lstatSync(git).isDirectory()) return false;
    return readFileSync(join(git, "description"), "utf8") === ROOT_MARK;
  } catch {
    return false;
  }
}

/** Lay an empty repository at `dir`. One a drive left (its process killed before its end) is laid again; any other `.git`
 *  there is never touched, and the drive does not start: OpenCode would read config from that repository's top down. */
export function layProjectRoot(dir: string): void {
  const git = join(dir, ".git");
  let there = true;
  try {
    lstatSync(git);
  } catch {
    there = false;
  }
  if (there) {
    if (!laid(git)) throw new Error(`opencode: ${git} is there and no drive laid it: OpenCode's project would be that repository, and it reads config from its top down`);
    rmSync(git, { recursive: true, force: true });
  }
  mkdirSync(git, { mode: 0o700 });
  writeFileSync(join(git, "description"), ROOT_MARK, { mode: 0o600 });
  mkdirSync(join(git, "objects"), { mode: 0o700 });
  mkdirSync(join(git, "refs"), { mode: 0o700 });
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
}

/** Take away the repository a drive laid at `dir`; anything else there stays. */
export function clearProjectRoot(dir: string): void {
  const git = join(dir, ".git");
  if (laid(git)) rmSync(git, { recursive: true, force: true });
}

/** Refuse the drive unless git, run as OpenCode will run it (its environment, under the host's confinement), says `dir`
 *  is its repository's top: with no git, or one that refuses the folder, OpenCode's project would be "/". */
export async function checkProjectRoot(dir: string, env: Record<string, string>, confine?: ConfineChild): Promise<void> {
  const run = confined({ command: "git", args: ["rev-parse", "--show-toplevel"] }, confine);
  const top = await new Promise<string | Error>((resolve) => {
    execFile(run.command, run.args, { cwd: dir, env, timeout: 30_000 }, (error, stdout, stderr) => resolve(error ? new Error(String(stderr).trim() || error.message) : String(stdout).trim()));
  });
  const real = realpathSync(dir);
  if (top instanceof Error || top !== real) {
    throw new Error(`opencode: git does not take ${real} as its repository's top (${top instanceof Error ? top.message : top}), so OpenCode would read config from every folder above it: the drive needs git on PATH`);
  }
}
