// A file saved once in a run's files, never over anything: what web_save writes, and the results a server's reply
// carries that the gateway files (fal's completed jobs, mcp-gateway.ts). One set of rules for both: the Workspace walks
// to the path without following a link (a link on the way is ESCAPE), and whatever is already at the path (a file, a
// folder, a link) is kept, so a save never follows or replaces it. The create itself never replaces (Workspace.writeNew:
// the local Workspace links a file in, an attached one moves one in without overwrite, and an Archil run disk makes a
// conditional PUT): a file another writer (a command, outside this process) makes at the path after the check is kept
// too. A Workspace with no such create: a filed result is not saved there at all, while web_save, asking for
// `checkThenWrite`, keeps its check then a write, so a file another writer makes between the two can be replaced there.
// Saves of one path on one Workspace in this process go one at a time, the check and the create together, on every
// backend: of two at once (one turn's two web_save calls) one saves and the other finds its file and is held, so no
// save answers saved for a file the other then replaces. Saves of other paths do not wait.
import { type Stat, type Workspace, WorkspaceError } from "./workspace/index.js";
import { relativePath } from "./workspace/paths.js";

/** What is already at `at`, never followed: undefined when nothing is. Throws the Workspace's error (a link on the way). */
export const heldAt = async (work: Workspace, at: string): Promise<Stat["kind"] | undefined> => (await work.stat(at))?.kind;

/** Each Workspace's saves in this process, by path: the last one's end, which the next save of that path waits for. A
 *  path's entry goes when its last save ends, and a Workspace's when it has none left. */
const saving = new WeakMap<Workspace, Map<string, Promise<void>>>();

/** `save` made once every earlier save of `at` on `work` has ended, whether it saved, was held or threw. */
async function oneAtATime<T>(work: Workspace, at: string, save: () => Promise<T>): Promise<T> {
  let path: string;
  try {
    path = relativePath(at);
  } catch {
    path = at; // A path the Workspace refuses: its own check says so, in its words.
  }
  let paths = saving.get(work);
  if (paths === undefined) saving.set(work, (paths = new Map()));
  const made = (paths.get(path) ?? Promise.resolve()).then(save);
  const ended = made.then(() => undefined, () => undefined);
  paths.set(path, ended);
  try {
    return await made;
  } finally {
    if (paths.get(path) === ended) paths.delete(path);
    if (paths.size === 0 && saving.get(work) === paths) saving.delete(work);
  }
}

/** `bytes` saved at `at` when nothing is there (`saved`), else what is there, kept (`held`). Throws the Workspace's
 *  error (a link on the way, a write that failed). On a Workspace that cannot make a file without the chance of
 *  replacing one (no writeNew) it throws REFUSED, unless `checkThenWrite` is set: then it checks, then writes, and
 *  a file another writer makes between the two is not kept. Another save of `at` on `work`
 *  in this process is never between the two: saves of one path go one at a time (oneAtATime). Once `signal` aborts,
 *  nothing is made: it is read right before the create, and its reason thrown. */
export async function saveOnce(work: Workspace, at: string, bytes: Uint8Array | string, options: { checkThenWrite?: boolean; signal?: AbortSignal } = {}): Promise<{ saved: true } | { held: Stat["kind"] }> {
  const create = typeof work.writeNew === "function" ? work.writeNew.bind(work) : undefined;
  if (!create && !options.checkThenWrite) throw new WorkspaceError("REFUSED", "this run's files cannot make a file without the chance of replacing one, so nothing is saved there once", { path: at });
  return oneAtATime(work, at, () => checkThenCreate(work, at, bytes, create, options.signal));
}

async function checkThenCreate(work: Workspace, at: string, bytes: Uint8Array | string, create: Workspace["writeNew"], signal?: AbortSignal): Promise<{ saved: true } | { held: Stat["kind"] }> {
  const held = await heldAt(work, at);
  if (held) return { held };
  signal?.throwIfAborted();
  if (!create) {
    await work.write(at, bytes);
    return { saved: true };
  }
  if (await create(at, bytes)) return { saved: true };
  // Something landed at the path after the check: what it is now, kept.
  return { held: (await heldAt(work, at)) ?? "other" };
}
