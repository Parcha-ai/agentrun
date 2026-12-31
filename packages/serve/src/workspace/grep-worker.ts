// LocalWorkspace's grep, in a worker thread: the caller's regex runs here, so one that backtracks without end blocks
// this thread, never the runner's, and local.ts terminates it at the deadline. It searches the folder `dir` names (on
// Linux, /proc/self/fd/<fd> of a folder local.ts holds open for it), or the one file `only` in it, opening every entry
// with O_NOFOLLOW: a link is skipped, never followed. Off /proc/self/fd (macOS), where `dir` is a path the box can swap
// for a link mid-search, each entry is opened by its path below `root` through no link anywhere on the way (beneath.ts:
// macOS's O_NOFOLLOW_ANY), so a link swapped in fails the open and the entry is skipped: no byte from outside is read.
// A job with `texts` searches those files' bytes instead, handed over whole (a claim's skills, revision-skills.ts
// readingSkills), by the same rules and under the same deadline. A job's `skip` folder is never opened, so nothing in it
// counts toward the limit.
// Each match is posted as it is found; the last message is `{ done: false | "max" }`.
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { openBeneathSync } from "./beneath.js";
import { foldedBelow } from "./folded.js";
import { globMatcher } from "./glob.js";

/** A file grep searches from its bytes: `path` is its match path, and what a glob is tested against. */
export type GrepText = { readonly path: string; readonly bytes: Uint8Array };

export type GrepJob = GrepRules & (GrepFolder | { readonly texts: readonly GrepText[] });

type GrepFolder = {
  readonly dir: string;
  /** `dir`'s path below the root (or the file's, with `only`): each match's path starts with it. */
  readonly rel: string;
  /** Whether `dir` is /proc/self/fd/<fd> (Linux): else a path, and every entry is opened by `rel` below `root`. */
  readonly procFd: boolean;
  /** The real path every entry is opened from, none of the folders below it a link: the workspace's root, or a folder above. */
  readonly root: string;
  /** The workspace's root below `root`, where that is a folder above it. */
  readonly base?: string;
  readonly only?: string;
};

export type GrepRules = {
  readonly pattern: string;
  readonly glob?: string;
  readonly limit: number;
  readonly fileMax: number;
  readonly lineMax: number;
  readonly probe: number;
  /** A folder's segments (GrepOptions skip): an entry there, by folded names (foldedBelow), is never opened. */
  readonly skip?: readonly string[];
};
type Match = { path: string; line: number; text: string };

const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;

const sorted = (names: string[]): string[] => names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

function run(job: GrepJob, post: (message: unknown) => void): void {
  const regex = new RegExp(job.pattern);
  const glob = job.glob === undefined ? undefined : { test: globMatcher(job.glob), whole: job.glob.includes("/") };
  let found = 0;
  const STOP = Symbol("stop");

  /** Whether `rel` is in the folder the job skips. */
  const skipped = (rel: string): boolean => job.skip !== undefined && foldedBelow(rel.split("/"), job.skip) !== undefined;
  /** Whether a file of `size` bytes at `rel`, named `name`, is searched: within the size, and the glob's. */
  const searched = (size: number, rel: string, name: string): boolean => size <= job.fileMax && !(glob && !glob.test(glob.whole ? rel : name));
  const searchFile = (fd: number, size: number, rel: string, name: string): void => {
    if (!searched(size, rel, name)) return;
    const content = Buffer.alloc(size);
    let filled = 0;
    while (filled < size) {
      const got = readSync(fd, content, filled, size - filled, filled);
      if (got === 0) break;
      filled += got;
    }
    searchBytes(content.subarray(0, filled), rel);
  };
  /** A file's `bytes` searched, its matches at `rel`; a binary one (a NUL in its first `probe` bytes) is skipped. */
  const searchBytes = (bytes: Uint8Array, rel: string): void => {
    if (bytes.subarray(0, job.probe).includes(0)) return;
    const lines = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.endsWith("\r") ? lines[i]!.slice(0, -1) : lines[i]!;
      if (!regex.test(line)) continue;
      if (found === job.limit) throw STOP;
      found++;
      // Posted at once: the next line's test may be the one the deadline stops, and this match must not go with it.
      const match: Match = { path: rel, line: i + 1, text: line.length > job.lineMax ? line.slice(0, job.lineMax) : line };
      post({ matches: [match] });
    }
  };
  /** Entry `name` of folder `dir` (`rel` below the root), opened without following a link (off /proc/self/fd, none on
   *  the way either), searched if it is a file or a folder; never opened in the folder the job skips. */
  const searchEntry = (folder: GrepFolder, dir: string, name: string, rel: string): void => {
    if (skipped(rel)) return;
    let fd: number;
    try {
      fd = folder.procFd ?openSync(`${dir}/${name}`, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) : openBeneathSync(folder.root, folder.base ? `${folder.base}/${rel}` : rel, O_RDONLY | O_NONBLOCK);
    } catch {
      return;
    }
    try {
      const stats = fstatSync(fd);
      if (stats.isDirectory()) searchDir(folder, folder.procFd ? `/proc/self/fd/${fd}` : `${dir}/${name}`, rel);
      else if (stats.isFile()) searchFile(fd, stats.size, rel, name);
    } finally {
      closeSync(fd);
    }
  };
  const searchDir = (folder: GrepFolder, dir: string, rel: string): void => {
    let names: string[];
    try {
      names = sorted(readdirSync(dir));
    } catch {
      return;
    }
    for (const name of names) searchEntry(folder, dir, name, rel === "" ? name : `${rel}/${name}`);
  };

  try {
    if ("texts" in job) {
      for (const { path, bytes } of job.texts) if (!skipped(path) && searched(bytes.byteLength, path, path.slice(path.lastIndexOf("/") + 1))) searchBytes(bytes, path);
    } else if (job.only === undefined) searchDir(job, job.dir, job.rel);
    else searchEntry(job, job.dir, job.only, job.rel);
    post({ done: false });
  } catch (error) {
    if (error !== STOP) throw error;
    post({ done: "max" });
  }
}

if (parentPort) run(workerData as GrepJob, (message) => parentPort!.postMessage(message));
