// A baked harness's executables are root's and exec-only (mode 0711), so the processes they start are not dumpable: a
// process of the server's own user can't read their environment, descriptors or memory. The server's user then can't
// read their bytes either, and every check that hashes a harness's binary (a pin's sha256, a baked install's seal) would
// refuse it. sealedExecOnly is the one rule that lets such a check go on without reading the file: the image's build
// hashed it as root and wrote its sha256, mode and size in the install's seal, and a file only root can change, in a
// folder chain only root can change, under the image's own baked root, is the file the build hashed while it keeps the
// mode and size the seal names. Only root could have changed its bytes, and root already holds everything.
//
// It applies only where opening the file failed with EACCES. Anything else (no file, a link, a loop, another error)
// is the caller's refusal, as before. The baked root is never taken from the environment or a run's input: it is the one
// line of a root-owned file at a constant path (BAKED_ROOT_FILE), written by the image's build.
import { lstatSync, readFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, normalize, sep } from "node:path";

/** The file an image's build writes the baked harnesses' root into (one absolute path, one line): root's, read-only. */
export const BAKED_ROOT_FILE = "/etc/agentrun/baked-harnesses";

/** What an install's seal says of one of its exec-only files: what the build hashed, as root, and the mode and size it
 *  left it with. Keyed in the seal by the file's path inside the install. */
export type SealedExecOnly = { readonly sha256: string; readonly mode: number; readonly size: number };

/** The seal beside an install `<root>/<install>`: `<root>/<install>.seal.json`. */
export const sealPathOf = (install: string): string => `${install}.seal.json`;

/** Whether `st` is root's and no one else can write it. */
const rootOnly = (st: Stats): boolean => st.uid === 0 && (st.mode & 0o022) === 0;

/** Whether every folder from `top` up to / is a folder (no link) held by root alone. */
function rootChain(top: string): boolean {
  for (let at = top; ; at = dirname(at)) {
    let st: Stats;
    try {
      st = lstatSync(at);
    } catch {
      return false;
    }
    if (!st.isDirectory() || !rootOnly(st)) return false;
    if (dirname(at) === at) return true;
  }
}

/** The image's baked root, from `file` (BAKED_ROOT_FILE): when the file is a regular file root alone holds, in a folder
 *  chain root alone holds, naming one absolute, normalized path (not /) that is itself a folder root alone holds in such a
 *  chain; else undefined. `file` is a parameter for tests only; nothing a run or the environment says reaches it. */
export function bakedRoot(file: string = BAKED_ROOT_FILE): { root: string; dev: number } | undefined {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || !rootOnly(st) || !rootChain(dirname(file))) return undefined;
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
    const root = lines.length === 1 ? lines[0]! : "";
    if (!isAbsolute(root) || normalize(root) !== root || root === sep || root.endsWith(sep)) return undefined;
    if (!rootChain(root)) return undefined;
    return { root, dev: lstatSync(root).dev };
  } catch {
    return undefined;
  }
}

/** The seal's entry for `within` in the install at `install`, when the seal is a regular file root alone holds on the
 *  root's device and names a whole entry for it; else undefined. */
function sealedEntry(install: string, within: string, dev: number): SealedExecOnly | undefined {
  try {
    const path = sealPathOf(install);
    const st = lstatSync(path);
    if (!st.isFile() || !rootOnly(st) || st.dev !== dev) return undefined;
    const seal = JSON.parse(readFileSync(path, "utf8")) as { execOnly?: Record<string, Partial<SealedExecOnly>> };
    const entry = seal.execOnly && Object.hasOwn(seal.execOnly, within) ? seal.execOnly[within] : undefined;
    if (!entry || typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) return undefined;
    if (!Number.isInteger(entry.mode) || !Number.isInteger(entry.size)) return undefined;
    return { sha256: entry.sha256, mode: entry.mode!, size: entry.size! };
  } catch {
    return undefined;
  }
}

/** What the image's build sealed of the file at `path`, which this process could not open (`openError`), when it holds
 *  to the seal without being read: `openError` is EACCES; `path` is absolute and normalized, inside an install directly
 *  under the image's baked root (bakedRoot); it and every folder from it up to that root are no link, root's alone and
 *  on the root's device; it is a regular file whose mode is exactly the sealed mode and whose size is the sealed size;
 *  and its install's seal is root's alone and names it. Undefined otherwise: the caller refuses as it would have. */
export function sealedExecOnly(path: string, openError: unknown, rootFile: string = BAKED_ROOT_FILE): SealedExecOnly | undefined {
  if ((openError as NodeJS.ErrnoException | undefined)?.code !== "EACCES") return undefined;
  if (!isAbsolute(path) || normalize(path) !== path) return undefined;
  const baked = bakedRoot(rootFile);
  if (!baked || !path.startsWith(baked.root + sep)) return undefined;
  const parts = path.slice(baked.root.length + 1).split(sep);
  if (parts.length < 2 || parts.some((part) => part === "" || part === "." || part === "..")) return undefined;
  const install = `${baked.root}${sep}${parts[0]}`;
  for (let at = dirname(path); ; at = dirname(at)) {
    let st: Stats;
    try {
      st = lstatSync(at);
    } catch {
      return undefined;
    }
    if (!st.isDirectory() || !rootOnly(st) || st.dev !== baked.dev) return undefined;
    if (at === baked.root) break;
  }
  let st: Stats;
  try {
    st = lstatSync(path);
  } catch {
    return undefined;
  }
  if (!st.isFile() || !rootOnly(st) || st.dev !== baked.dev) return undefined;
  const entry = sealedEntry(install, parts.slice(1).join("/"), baked.dev);
  if (!entry || (st.mode & 0o7777) !== entry.mode || st.size !== entry.size) return undefined;
  return entry;
}
