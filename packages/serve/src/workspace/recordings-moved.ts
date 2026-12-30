// The recordings earlier versions kept beside each run's folder (<data>/disk/agents/<agent>/runs/<run>/recordings), taken
// to the place of their own (paths.ts recordingsFolder). Once per data folder, at a server's start: a mark says it is done,
// and from then on a folder of that name in an agent's folder is the agent's.
import { lstat, mkdir, open, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { syncDir } from "../server-fs.js";
import { foldersOf } from "./local.js";
import { DISK_DIR, RECORDINGS } from "./paths.js";
import { isWorkspaceError } from "./workspace.js";

const MARK = ".moved";

/** Takes them there, each folder on the way reached name by name and no link followed. `log` gets one line for each that
 *  could not be moved; a move that did not come to its end goes on at the next start. */
export async function moveRecordings(data: string, log: (line: string) => void): Promise<void> {
  const to = join(data, RECORDINGS);
  if (await lstat(join(to, MARK)).then(() => true, () => false)) return;
  await mkdir(to, { recursive: true, mode: 0o700 });
  const disk = foldersOf(data);
  const agents = `${DISK_DIR}/agents`;
  let left = false;
  const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT" || (isWorkspaceError(error) && error.code === "NOT_FOUND");
  /** The folders in `path`, links left out; none where it is not there. */
  const foldersIn = (path: string): Promise<string[]> =>
    disk.inFolder(path, async ({ self }) => (await readdir(self, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name)).catch((error: unknown) => {
      if (missing(error)) return [];
      left = true;
      log(`the recordings under ${path} could not be moved to ${RECORDINGS}/: ${(error as Error).message}`);
      return [];
    });
  for (const agent of await foldersIn(agents)) {
    for (const run of await foldersIn(`${agents}/${agent}/runs`)) {
      await disk.inFolder(`${agents}/${agent}/runs/${run}`, async (folder) => {
        // A link of that name is no recordings folder: left where it is.
        if (!(await lstat(folder.at(RECORDINGS))).isDirectory()) return;
        await mkdir(join(to, agent), { recursive: true, mode: 0o700 });
        await rename(folder.at(RECORDINGS), join(to, agent, run));
      }).catch((error: unknown) => {
        if (missing(error)) return;
        left = true;
        log(`run ${run}'s recordings could not be moved to ${RECORDINGS}/: ${(error as Error).message}`);
      });
    }
  }
  if (left) return;
  await (await open(join(to, MARK), "a", 0o600)).close();
  await syncDir(to);
}
