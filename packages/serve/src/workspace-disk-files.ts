// EXPERIMENTAL: the files of a workspace's own disk (workspace/workspace-disk.ts) as GET, PUT and DELETE
// /v2/workspace/disk/files[/{path}] take them. Anything on the disk is read, so a person or a pane's owner sees every
// pane's folder live; only what people write is written (or deleted) here:
//   desk/...               the workspace's instructions and notes (desk/AGENTS.md)
//   agents/<agent>/...     each agent's folder (agents/<agent>/AGENTS.md)
// and never
//   wt/...                 each pane's folder is written by its own pane alone (its box holds the only write)
//   repos/...              the server's bare mirrors, which only the server updates
//   anything at the root   the disk's root holds its four folders only
// and neither read, listed, written nor deleted
//   .model-logins/...      a host's sealed model logins, which their own routes alone reach (model-login-store.ts):
//                          refused by name, on the path as normalized and folded, so no spelling of it gets by
// A path is checked as an agent home's is (home-path.ts): percent-decoded, plain segments, no dot segment, at most 1024
// characters with no segment over 255 bytes, and a write no deeper than the list goes.
import { checkedPath, checkPathLength, checkPlainSegments, checkWriteDepth, decodedPath, ownedBy } from "./home-path.js";
import { ApiError } from "./errors.js";
import type { Workspace } from "./workspace/workspace.js";
import { MODEL_LOGINS_FOLDER, WORKSPACE_FOLDERS } from "./workspace/workspace-disk.js";

/** The folders a list with no `under` walks, in the order it lists them (each sorted by path): what people write. */
export const LISTED_BY_DEFAULT = ["desk", "agents"] as const;

/** Why `rel` is not written through the API, or undefined when it may be. */
export function diskWriteRefusal(rel: string): string | undefined {
  const parts = rel.split("/");
  if (parts[0] === "desk" && parts.length >= 2) return undefined;
  if (parts[0] === "agents" && parts.length >= 3) return undefined;
  if (parts[0] === "wt") return "wt/ holds one folder per pane, and each is written by its own pane alone";
  if (parts[0] === "repos") return "repos/ holds the server's mirrors of the workspace's repositories, which only the server updates";
  if (parts[0] === "agents") return "a file of agents/ is in an agent's folder: agents/<agent>/<file>";
  if (parts[0] === "desk") return "desk/ is a folder: name a file in it, such as desk/AGENTS.md";
  return `the disk's root holds its folders only (${WORKSPACE_FOLDERS.map((folder) => `${folder}/`).join(", ")}): people write under desk/ and agents/<agent>/`;
}

/** A path on the workspace disk as its file routes take it (this module's header): refused in words when it is not one,
 *  or, for a write or a delete, when it is not under desk/ or an agent's folder. `raw` is a URL path's, each segment
 *  percent-encoded; `decoded`: it was decoded already (a query value), and is checked as it is, never decoded again;
 *  `verb`: what a refusal says is not done to the path. */
export function diskFilePath(raw: string, write: boolean, { decoded = false, verb = "written" }: { decoded?: boolean; verb?: "written" | "removed" } = {}): string {
  const rel = decoded ? raw : decodedPath(raw);
  checkPlainSegments(rel);
  if (ownedBy([MODEL_LOGINS_FOLDER], rel) !== undefined) throw new ApiError("system_file_forbidden", `${MODEL_LOGINS_FOLDER}/ holds sealed model logins, which are not files of the disk`, { details: { reason: "host_owned" } });
  checkedPath(rel, "not served here: a dot-name on the workspace disk is its owner's");
  checkPathLength(rel);
  if (!write) return rel;
  const refusal = diskWriteRefusal(rel);
  if (refusal !== undefined) throw new ApiError("system_file_forbidden", `${rel} is not ${verb} through the API: ${refusal}`, { details: { reason: "not_written_here" } });
  checkWriteDepth(rel);
  return rel;
}

const RUN_FOLDERS = /^agents\/[^/]+\/runs(?:\/|$)/;
/** The workspace disk's folder `root` with no run's folder in it, not listed and refused by name: where runs' files are
 *  checked (workspace/checked-files.ts), they are read through their run alone. */
export function withoutRunFolders(folder: Workspace, root: string): Workspace {
  const hidden = (path: string): boolean => RUN_FOLDERS.test(path === "" ? root : `${root}/${path}`);
  const refused = () => new ApiError("system_file_forbidden", "A run's files are read through the run.", { details: { reason: "run_files" } });
  const open = (path: string): string => {
    if (hidden(path)) throw refused();
    return path;
  };
  const { fileEntry } = folder;
  return {
    ...folder,
    listDeep: undefined,
    read: async (path, range) => folder.read(open(path), range),
    list: async (dir) => (await folder.list(open(dir))).filter((entry) => !hidden(dir === "" ? entry.name : `${dir}/${entry.name}`)),
    stat: async (path) => folder.stat(open(path)),
    ...(fileEntry === undefined ? {} : { fileEntry: async (path: string) => fileEntry.call(folder, open(path)) }),
    grep: async () => Promise.reject(refused()),
    write: async (path, ...rest) => folder.write(open(path), ...rest),
    remove: async (path, ...rest) => folder.remove(open(path), ...rest),
  };
}
