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
import { type BigIntStats, lstatSync, readFileSync, type Stats } from "node:fs";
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
    const root = rootNamedIn(file);
    if (root === undefined || !rootChain(root)) return undefined;
    return { root, dev: lstatSync(root).dev };
  } catch {
    return undefined;
  }
}

/** The one root `file` names (one absolute, normalized path, not /), read without asking who holds it; else undefined.
 *  bakedRoot's reading of the file, for a process that can't tell who holds it (heldWithoutOwners). */
export function rootNamedIn(file: string = BAKED_ROOT_FILE): string | undefined {
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
    const root = lines.length === 1 ? lines[0]! : "";
    return isAbsolute(root) && normalize(root) === root && root !== sep && !root.endsWith(sep) ? root : undefined;
  } catch {
    return undefined;
  }
}

// ---- a run's process in a user namespace that maps no id onto root's -----------------------------------------------------
//
// A run started in a user namespace of its own uid alone (a sandbox around each run) sees every file root holds as
// the kernel's overflow uid (65534), so no check above can tell root's files from anyone else's there. Its runner, which
// sees the owners, has already looked at the install for the claim (the server's harness-install.ts bakedLook): root's
// alone, every entry's stat line taken. Such a process holds the install to that look by stat alone, less the owner
// (heldWithoutOwners there), and records here what it held, so that an exec-only program in it is answered by its seal
// (sealedExecOnly) only while it is that same file.

/** An entry's stat line, without its owner: device, inode, size, modification and change times (ns), and mode. Nothing
 *  is lost by leaving the owner out: chown and chmod each set the change time to the kernel's clock, which no call from
 *  userspace sets back, so an owner changed since a line was taken changes that line too; and a file put in its place is
 *  another inode. The owner is the one field a user namespace shows otherwise (an unmapped owner is the overflow uid). */
export const statLine = (st: BigIntStats): string => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}`;

/** Whether this process is in a user namespace that maps no id onto its parent namespace's uid 0: its uid map
 *  (`/proc/self/uid_map`, lines of `inside outside count`) read, at least one line, every line well formed, and none whose
 *  outside range holds 0. False when the map can't be read or parsed, and in the initial namespace (`0 0 4294967295`).
 *  `map` is a parameter for tests only. */
export function rootUnmapped(map?: string): boolean {
  let text: string;
  try {
    text = map ?? readFileSync("/proc/self/uid_map", "utf8");
  } catch {
    return false;
  }
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length === 0) return false;
  for (const line of lines) {
    const fields = line.split(/\s+/);
    if (fields.length !== 3 || !fields.every((field) => /^\d+$/.test(field))) return false;
    const outside = Number(fields[1]);
    const count = Number(fields[2]);
    if (count < 1) return false;
    if (outside === 0) return false;
  }
  return true;
}

/** The installs this process holds to its runner's look without their owners (holdWithoutOwners), by folder: each file's
 *  stat line in its walk (statLine), by its path inside the install, and its seal's stat line. */
const heldInstalls = new Map<string, { readonly files: ReadonlyMap<string, string>; readonly seal: string }>();

/** Records that this process, in a user namespace that maps no id onto root's (rootUnmapped), held the install at
 *  `install` to a look its runner took (the walk's stat line of each of its files, `files`, by path inside it, and its
 *  seal's, `seal`, as the runner found them): sealedExecOnly answers an exec-only program in it by that seal while the
 *  program and the seal keep those lines. Nothing is recorded where root's ids are mapped here. */
export function holdWithoutOwners(install: string, files: ReadonlyMap<string, string>, seal: string): void {
  if (!rootUnmapped() || !isAbsolute(install) || normalize(install) !== install) return;
  heldInstalls.set(install, { files, seal });
}

/** sealedExecOnly where the owners can't be seen: the program at `path` is a file of an install this process held
 *  (holdWithoutOwners) with the stat line the walk found, the install's seal has the line the runner found, and the
 *  seal's entry for it names the program's mode and size. Else undefined. */
function heldSealed(path: string): SealedExecOnly | undefined {
  if (!rootUnmapped()) return undefined;
  for (const [install, held] of heldInstalls) {
    if (!path.startsWith(install + sep)) continue;
    const within = path.slice(install.length + 1);
    const line = held.files.get(within);
    try {
      const st = lstatSync(path, { bigint: true });
      if (line === undefined || !st.isFile() || statLine(st) !== line) return undefined;
      const sealSt = lstatSync(sealPathOf(install), { bigint: true });
      if (!sealSt.isFile() || statLine(sealSt) !== held.seal) return undefined;
      const entry = sealEntryIn(sealPathOf(install), within);
      if (!entry || Number(st.mode & 0o7777n) !== entry.mode || Number(st.size) !== entry.size) return undefined;
      return entry;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The seal's entry for `within` in the install at `install`, when the seal is a regular file root alone holds on the
 *  root's device and names a whole entry for it; else undefined. */
function sealedEntry(install: string, within: string, dev: number): SealedExecOnly | undefined {
  try {
    const path = sealPathOf(install);
    const st = lstatSync(path);
    if (!st.isFile() || !rootOnly(st) || st.dev !== dev) return undefined;
    return sealEntryIn(path, within);
  } catch {
    return undefined;
  }
}

/** The whole entry for `within` in the seal at `path`, read as it is; else undefined. */
function sealEntryIn(path: string, within: string): SealedExecOnly | undefined {
  try {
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
  // No root this process can see root's: only an install it held to its runner's look without owners (heldSealed).
  if (!baked) return heldSealed(path);
  if (!path.startsWith(baked.root + sep)) return undefined;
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
