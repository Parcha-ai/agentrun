// A run's folder is never made through a symbolic link. Asked at the claim, right before a folder is made or re-owned.
import { lstat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { ClaimRefused } from "../runner/loop-contract.js";

/** A claim refused for good at a symbolic link below the data folder. Its words name the link by its path below the data
 *  folder, never where it points. */
export class LinkedFolder extends ClaimRefused {
  constructor(below: string) {
    super(`${below} is a symbolic link, and a run's folder is never made through one`);
  }
}

/** The first symbolic link below `data` on the way to `folder`, `folder` itself included, as its path below `data`;
 *  undefined with none. Each name is looked at without being followed. `data` and what is above it may be links. */
export async function linkBelow(data: string, folder: string): Promise<string | undefined> {
  let at = data;
  for (const name of relative(data, folder).split(sep)) {
    at = join(at, name);
    const found = await lstat(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!found) return undefined;
    if (found.isSymbolicLink()) return relative(data, at);
  }
  return undefined;
}

/** Throws LinkedFolder at the first of `folders` that has a symbolic link below `data` on its way (linkBelow). */
export async function refuseLinkedFolders(data: string, ...folders: readonly string[]): Promise<void> {
  for (const folder of folders) {
    const link = await linkBelow(data, folder);
    if (link !== undefined) throw new LinkedFolder(link);
  }
}
