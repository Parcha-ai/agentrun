// A run that works on a machine's own disk: a sandbox somebody else made, whose files are theirs and stay where they are.
// Nothing of this server's is mounted or copied there, so the run has two folders, both on the machine:
//   folder  where the agent works: its shell starts there, and read, write and edit take paths in it. The machine's
//           owner's (a repository, say), so nothing of the run's own is ever put in it.
//   files   the run's own files: its skills, what it was given, its background commands' logs, bash's long outputs and
//           TMPDIR, what its MCP servers file. Apart from `folder`, so the owner's `git status` shows the agent's work
//           alone.
// Each is a Workspace through the machine's daemon (attach.ts), never through a folder of this server: what needs one
// (a mount, the server's own search) is refused in words.
import { posix } from "node:path";
import { type AttachableComputer, attachedWorkspace } from "./attach.js";
import { type Workspace, WorkspaceError } from "./workspace.js";

/** The run's two folders on the machine, absolute. Neither is the other, or in it. */
export type MachineFolders = { readonly folder: string; readonly files: string };

const refuse = (words: string) => async (): Promise<never> => {
  throw new WorkspaceError("REFUSED", words, { words });
};
/** What stands under such a Workspace on this server: nothing. */
const nothingHere: Pick<Workspace, "grep" | "mountSpec"> = {
  grep: refuse("this run works on a machine's own disk, which this server can't search: search it with bash (grep or rg)"),
  mountSpec: refuse("this run works on a machine's own disk: no folder of this server is mounted in it"),
};

const inside = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** `folders` checked by their names alone: each absolute, written one way, not the disk's root, and neither the other or
 *  in it. Refused in words otherwise. */
export function checkMachineFolders({ folder, files }: MachineFolders): void {
  for (const [what, path] of [["the working folder", folder], ["the folder of the run's own files", files]] as const) {
    if (!path.startsWith("/") || path === "/" || path.endsWith("/") || path.includes("\0") || path.includes("\\") || posix.normalize(path) !== path) {
      throw new WorkspaceError("REFUSED", `${what} on the machine is an absolute path below its root with no ".", ".." or empty part, not ${JSON.stringify(path)}`);
    }
  }
  if (inside(folder, files) || inside(files, folder)) {
    throw new WorkspaceError("REFUSED", `the run's own files are kept apart from its working folder on the machine: ${JSON.stringify(files)} and ${JSON.stringify(folder)} are one folder, or one is in the other`);
  }
}

/** The text every background command of the run whose own files are in `files` starts with, which does nothing: how its
 *  commands are told from another run's on the machine, whose daemon lists every one since it started. */
export const ownCommands = (files: string): string => `: '${files.replaceAll("'", `'\\''`)}'; `;

/** The run's two folders on `computer`'s own disk, each a Workspace. A background process started through `folder` runs
 *  there, and its log goes in `files`. */
export function machineDisk(computer: Pick<AttachableComputer, "id" | "client">, folders: MachineFolders): { readonly folder: Workspace; readonly files: Workspace } {
  checkMachineFolders(folders);
  return {
    folder: attachedWorkspace(nothingHere, computer, { root: folders.folder, logs: folders.files }),
    files: { ...attachedWorkspace(nothingHere, computer, { root: folders.files }), at: folders.files },
  };
}
