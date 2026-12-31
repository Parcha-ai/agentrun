// The recordings earlier versions kept beside each run's folder (<data>/disk/agents/<agent>/runs/<run>/recordings), taken
// to the place of their own (paths.ts recordingsFolder). Once per data folder, at a server's start: a mark says it is done,
// and from then on a folder of that name in an agent's folder is the agent's.
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, rmdir, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { syncDir } from "../server-fs.js";
import { type FolderAt, foldersOf } from "./local.js";
import { DISK_DIR, RECORDINGS } from "./paths.js";
import { isWorkspaceError } from "./workspace.js";

const MARK = ".moved";
/** The runs of an agent moved at once: the server starts only once they are. */
const AT_ONCE = 32;

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code;
const readable = (path: string) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

/** Whether two files hold the same bytes. */
async function same(one: string, other: string): Promise<boolean> {
  const sizes = await Promise.all([lstat(one), lstat(other)]);
  if (!sizes.every((file) => file.isFile()) || sizes[0].size !== sizes[1].size) return false;
  const sums = [one, other].map(async (path) => {
    const sum = createHash("sha256");
    for await (const piece of (await readable(path)).createReadStream()) sum.update(piece as Buffer);
    return sum.digest("hex");
  });
  const [first, second] = await Promise.all(sums);
  return first === second;
}

/** The recordings in `from` taken to `to` one by one, where `to` holds some already or is on another file system. One that
 *  is there is never written over: the same file again is only removed from `from`, another of its name takes its
 *  computer's next free number (computer-record.ts fileName). On another file system a file is copied whole and synced
 *  under a name of its own first, so a copy cut short starts again. What is no file stays where it is. */
async function oneByOne(from: FolderAt, to: string, move: typeof rename): Promise<void> {
  const part = join(to, ".part");
  await mkdir(to, { recursive: true, mode: 0o700 });
  await rm(part, { force: true });
  const names = (await readdir(from.self, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  // A computer's files in the order it recorded them: its first has no number.
  const order = new Intl.Collator("en", { numeric: true });
  const stem = (name: string): string => name.replace(/\.[^.]*$/, "");
  for (const name of names.sort((one, other) => order.compare(stem(one), stem(other)))) {
    const source = from.at(name);
    const [, base, n, end] = /^(.*?)(?:-(\d+))?(\.[^.]*)?$/s.exec(name)!;
    let place: string | undefined = join(to, name);
    for (let next = Number(n ?? 1) + 1; await lstat(place).then(() => true, () => false); next++) {
      if (await same(source, place)) {
        place = undefined;
        break;
      }
      place = join(to, `${base}-${next}${end ?? ""}`);
    }
    if (place !== undefined) {
      try {
        await move(source, place);
        continue;
      } catch (error) {
        if (codeOf(error) !== "EXDEV") throw error;
      }
      await pipeline((await readable(source)).createReadStream(), createWriteStream(part, { flags: "wx", mode: 0o600, flush: true }));
      await rename(part, place);
      await syncDir(to);
    }
    await unlink(source);
  }
}

/** Takes them there, each folder on the way reached name by name and no link followed. `log` gets one line for each that
 *  could not be moved; a move that did not come to its end goes on at the next start. `move`: a test's rename. */
export async function moveRecordings(data: string, log: (line: string) => void, move: typeof rename = rename): Promise<void> {
  const to = join(data, RECORDINGS);
  if (await lstat(join(to, MARK)).then(() => true, () => false)) return;
  await mkdir(to, { recursive: true, mode: 0o700 });
  const disk = foldersOf(data);
  const agents = `${DISK_DIR}/agents`;
  let left = false;
  const missing = (error: unknown): boolean => codeOf(error) === "ENOENT" || (isWorkspaceError(error) && error.code === "NOT_FOUND");
  /** The folders in `path`, links left out; none where it is not there. */
  const foldersIn = (path: string): Promise<string[]> =>
    disk.inFolder(path, async ({ self }) => (await readdir(self, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name)).catch((error: unknown) => {
      if (missing(error)) return [];
      left = true;
      log(`the recordings under ${path} could not be moved to ${RECORDINGS}/: ${(error as Error).message}`);
      return [];
    });
  for (const agent of await foldersIn(agents)) {
    const runs = await foldersIn(`${agents}/${agent}/runs`);
    const moveOf = (run: string): Promise<void> =>
      disk.inFolder(`${agents}/${agent}/runs/${run}`, async (folder) => {
        // A link of that name is no recordings folder: left where it is.
        if (!(await lstat(folder.at(RECORDINGS))).isDirectory()) return;
        await mkdir(join(to, agent), { recursive: true, mode: 0o700 });
        const place = join(to, agent, run);
        try {
          await move(folder.at(RECORDINGS), place);
        } catch (error) {
          if (!["EXDEV", "ENOTEMPTY", "EEXIST"].includes(codeOf(error) ?? "")) throw error;
          await disk.inFolder(`${agents}/${agent}/runs/${run}/${RECORDINGS}`, (from) => oneByOne(from, place, move));
          await rmdir(folder.at(RECORDINGS)).catch((left: unknown) => {
            if (codeOf(left) !== "ENOTEMPTY") throw left;
          });
        }
      }).catch((error: unknown) => {
        if (missing(error)) return;
        left = true;
        log(`run ${run}'s recordings could not be moved to ${RECORDINGS}/: ${(error as Error).message}`);
      });
    for (let at = 0; at < runs.length; at += AT_ONCE) await Promise.all(runs.slice(at, at + AT_ONCE).map(moveOf));
  }
  if (left) return;
  await (await open(join(to, MARK), "a", 0o600)).close();
  await syncDir(to);
}
