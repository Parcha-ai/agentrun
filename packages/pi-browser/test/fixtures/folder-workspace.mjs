// A DownloadsWorkspace over a folder, for the tests: every path relative to `root`, each folder on the way and the
// last part checked by lstat, so a link anywhere is refused (ESCAPE), and a read opens O_NONBLOCK and refuses anything
// but a regular file. Unlike a host's own (agentrun-serve's walks by handles), nothing here holds against a link swapped
// in after the check: the race is agentrun-serve's tests'.
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";

const failure = (code, message) => Object.assign(new Error(message), { code });

export function folderWorkspace(root) {
  /** The absolute path of `rel`, every folder on the way a real folder (or made, with `make`); with `folder`, `rel`
   *  itself is one of those folders. */
  const walk = async (rel, { make = false, folder = false } = {}) => {
    const parts = rel.split("/").filter((part) => part !== "" && part !== ".");
    if (parts.length === 0 || parts.includes("..")) throw failure("REFUSED", `${JSON.stringify(rel)} is no path in the workspace`);
    let at = root;
    for (const part of folder ? parts : parts.slice(0, -1)) {
      at = path.join(at, part);
      let there = await lstat(at).catch(() => null);
      if (!there && !make) throw failure("NOT_FOUND", `${JSON.stringify(rel)} is not there`);
      // A concurrent call may make the same folder between the lstat and the mkdir: what is there then is checked as
      // any other.
      if (!there) there = await mkdir(at).then(() => null, async (error) => { if (error.code === "EEXIST") return lstat(at); throw error; });
      if (there?.isSymbolicLink()) throw failure("ESCAPE", `${JSON.stringify(part)} is a symbolic link, and a workspace follows none`);
      if (there && !there.isDirectory()) throw failure(make ? "EXISTS" : "NOT_FOUND", `${JSON.stringify(part)} is not a directory`);
    }
    return folder ? at : path.join(at, parts.at(-1));
  };
  const last = (abs) => lstat(abs).catch((error) => { if (error.code === "ENOENT") return undefined; throw error; });
  return {
    async read(rel, range = {}) {
      const abs = await walk(rel);
      let handle;
      try { handle = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
        if (error.code === "ENOENT") throw failure("NOT_FOUND", `${JSON.stringify(rel)} is not there`);
        if (error.code === "ELOOP") throw failure("ESCAPE", `${JSON.stringify(rel)} is a symbolic link, and a workspace follows none`);
        throw error;
      }
      try {
        const stats = await handle.stat();
        if (!stats.isFile()) throw failure("REFUSED", `${JSON.stringify(rel)} is not a file`);
        const offset = range.offset ?? 0;
        const length = Math.max(0, Math.min(range.length ?? stats.size, stats.size - offset));
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        return buffer.subarray(0, bytesRead);
      } finally { await handle.close(); }
    },
    async stat(rel) {
      const abs = await walk(rel).catch((error) => { if (error.code === "NOT_FOUND") return undefined; throw error; });
      const stats = abs && (await last(abs));
      if (!stats) return undefined;
      return { kind: stats.isSymbolicLink() ? "link" : stats.isDirectory() ? "dir" : stats.isFile() ? "file" : "other", size: stats.isDirectory() ? 0 : stats.size, mtimeMs: stats.mtimeMs };
    },
    async mkdir(rel) {
      await walk(rel, { make: true, folder: true });
    },
    async write(rel, data) {
      const abs = await walk(rel, { make: true });
      const there = await last(abs);
      if (there?.isSymbolicLink()) throw failure("ESCAPE", `${JSON.stringify(rel)} is a symbolic link, and a workspace follows none`);
      const temp = path.join(path.dirname(abs), `.workspace-${randomBytes(8).toString("hex")}.tmp`);
      await writeFile(temp, data, { flag: "wx" });
      await rename(temp, abs);
    },
    async writeNew(rel, data) {
      const abs = await walk(rel, { make: true });
      const temp = path.join(path.dirname(abs), `.workspace-${randomBytes(8).toString("hex")}.tmp`);
      await writeFile(temp, data, { flag: "wx" });
      try {
        await link(temp, abs);
        return true;
      } catch (error) {
        if (error.code === "EEXIST") return false;
        throw error;
      } finally { await unlink(temp).catch(() => undefined); }
    },
    async remove(rel, { force = false } = {}) {
      const abs = await walk(rel).catch((error) => { if (force && error.code === "NOT_FOUND") return undefined; throw error; });
      const there = abs && (await last(abs));
      if (!there) { if (force) return; throw failure("NOT_FOUND", `${JSON.stringify(rel)} is not there`); }
      if (there.isSymbolicLink()) throw failure("ESCAPE", `${JSON.stringify(rel)} is a symbolic link, and a workspace follows none`);
      await unlink(abs);
    },
  };
}
