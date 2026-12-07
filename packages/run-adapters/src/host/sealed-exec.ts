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

// ---- a run's process started as a slot's uid, in a user namespace of that uid alone -------------------------------------
//
// A run's process started as a slot's uid in a user namespace that maps that uid to itself and nothing else sees every
// file root holds as the kernel's overflow uid (65534), so no check above can tell root's files from anyone else's
// there, and its / may be its own (a sandbox's tmpfs), so no chain up to / is the host's. Its runner, which sees the
// owners and the host's /, has already looked at the install for the claim (the server's harness-install.ts bakedLook):
// root's alone, every entry's stat line taken. Such a process holds the install to that look by every stat line of it
// but the owner (heldWithoutOwners there), its walk stopping at the install's own folder, and records here what it held.

/** The fields of an entry's stat line (statLine), in its order. */
export const STAT_FIELDS: readonly string[] = Object.freeze(["dev", "ino", "size", "mtime", "ctime", "mode", "nlink"]);

/** An entry's stat line, without its owner: device, inode, size, modification and change times (ns), mode and link
 *  count. Nothing is lost by leaving the owner out: chown and chmod each set the change time to the kernel's clock, which
 *  no call from userspace sets back, so an owner changed since a line was taken (even one put back) changes that line
 *  too; a hard link made to it moves both its link count and its change time; a file put in its place is another
 *  inode. The owner is the one field a user namespace shows otherwise (an unmapped owner is the overflow uid). */
export const statLine = (st: BigIntStats): string => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}:${st.nlink}`;

/** The fields (STAT_FIELDS) in which two stat lines differ, in that order: every field where either line is not one. */
export function statFieldsDiffering(was: string, now: string): string[] {
  const a = was.split(":");
  const b = now.split(":");
  if (a.length !== STAT_FIELDS.length || b.length !== STAT_FIELDS.length) return [...STAT_FIELDS];
  return STAT_FIELDS.filter((_, index) => a[index] !== b[index]);
}

/** Whether this process's uid map (`/proc/self/uid_map`, lines of `inside outside count`) is exactly one line mapping
 *  `uid` to itself, one id wide: `<uid> <uid> 1`, the map of a user namespace of a slot's uid alone. False for any
 *  other map (root mapped, a range, more lines, the initial namespace's `0 0 4294967295`), for uid 0, and where the map
 *  can't be read. `map` is a parameter for tests only. */
export function mappedAlone(uid: number, map?: string): boolean {
  if (!Number.isInteger(uid) || uid <= 0) return false;
  let text: string;
  try {
    text = map ?? readFileSync("/proc/self/uid_map", "utf8");
  } catch {
    return false;
  }
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length !== 1) return false;
  const fields = lines[0]!.split(/\s+/);
  return fields.length === 3 && fields[0] === String(uid) && fields[1] === String(uid) && fields[2] === "1";
}

/** The installs this process holds to its runner's look without their owners (holdWithoutOwners), by folder: the slot
 *  uid it was held as, each file's stat line in its walk (statLine), by its path inside the install, and its seal's. */
const heldInstalls = new Map<string, { readonly uid: number; readonly files: ReadonlyMap<string, string>; readonly seal: string }>();

/** Records that this process, started as slot uid `uid` in a user namespace of that uid alone (mappedAlone), held the
 *  install at `install` to a look its runner took: the walk's stat line of each of its files (`files`, by path inside
 *  it) and its seal's (`seal`), as the runner found them. Nothing is recorded unless this process is that uid, so mapped. */
export function holdWithoutOwners(install: string, uid: number, files: ReadonlyMap<string, string>, seal: string): void {
  if (process.getuid?.() !== uid || !mappedAlone(uid) || !isAbsolute(install) || normalize(install) !== install) return;
  heldInstalls.set(install, { uid, files, seal });
}

/** Whether this process holds the install at `install` without owners (holdWithoutOwners), still as that uid, so mapped:
 *  its owner-installed harness's own check then takes the runner's look for its bake and never reads it again. */
export function heldWithoutOwnersAt(install: string): boolean {
  const held = heldInstalls.get(install);
  return held !== undefined && process.getuid?.() === held.uid && mappedAlone(held.uid);
}

/** sealedExecOnly where the owners can't be seen (a process started as a slot's uid in a user namespace of it alone):
 *  the program at `path` is a file of an install this process held to its runner's look (holdWithoutOwners), this
 *  process is still the uid it held it as, so mapped (mappedAlone), the file's stat line is the one the walk found, less
 *  the owner but with its link count, the install's seal has the line the runner found, and the seal's entry for the
 *  program names its mode and size. Else undefined.
 *
 *  What this vouches for is the file the image's build hashed. That build's bake (the server's harness-install.ts
 *  sealPrograms, run as root) read the program, wrote its sha256, mode and size into the seal, and made it exec-only
 *  (root's, 0711). Nothing hashes it at runtime: neither the runner's user nor the slot's can read a root 0711 file, and
 *  the runner's own check answers it by this same seal (above, by owners). So the guarantee is the install's chain held
 *  by root alone since its build, which the runner saw in the host's view and this process holds by stat line: not a
 *  sha256 taken now. */
function heldSealed(path: string): SealedExecOnly | undefined {
  for (const [install, held] of heldInstalls) {
    if (!path.startsWith(install + sep)) continue;
    if (process.getuid?.() !== held.uid || !mappedAlone(held.uid)) return undefined;
    const within = path.slice(install.length + 1);
    const line = held.files.get(within);
    if (line === undefined) return undefined;
    try {
      const st = lstatSync(path, { bigint: true });
      if (!st.isFile() || statLine(st) !== line) return undefined;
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
 *  and its install's seal is root's alone and names it. Where this process can see no root's file as root's, only a file
 *  of an install it held to its runner's look without owners (heldSealed). Undefined otherwise: the caller refuses as it
 *  would have. */
export function sealedExecOnly(path: string, openError: unknown, rootFile: string = BAKED_ROOT_FILE): SealedExecOnly | undefined {
  if ((openError as NodeJS.ErrnoException | undefined)?.code !== "EACCES") return undefined;
  if (!isAbsolute(path) || normalize(path) !== path) return undefined;
  const baked = bakedRoot(rootFile);
  // No root this process can see as root's: only a file of an install it held to its runner's look without owners.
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
