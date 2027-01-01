// The one owner of the folder layout and of the relative-path rule.
//
// Layout, under a server's data directory, or from the root of an Archil disk (the same keys, without <data>/disk):
//   <data>/disk/agents/<agent>/runs/<run>/work   a run's folder (runFolder; runKey on a disk): its Workspace's root
//   <data>/disk/agents/<agent>/home              an agent's home (agentHomeFolder; homeKey): the files its owner keeps
//                                                for it
//   <data>/disk/agents/<agent>/workspace         an agent's workspace (agentWorkspaceFolder; agentWorkspaceKey), EXPERIMENTAL:
//                                                the folder every pane of the agent mounts in place of its run's
//                                                (runner/pane-loop.ts), its repository's checkout at its root
// and on this machine alone:
//   <data>/scratch/<agent>/<run>                 a run's scratch folder (scratchFolder): never on the disk above, so in
//                                                no Workspace: a harness's working directory, and its private files
//                                                in harness/run or harness/<claim's epoch>, swept at that claim's end
//                                                (runner/cli-run-spec.ts)
//   <data>/scratch-aside/<run>.<epoch>.<ms>.<hex>
//                                                a run's scratch folder moved aside whole, in one rename under the
//                                                scratch's hold, and removed after the hold is let go
//                                                (scratchAsideFolder; runner/cli-run-spec.ts setAside)
//   <data>/recordings/<agent>/<run>              a run's screen recordings (recordingsFolder): in no agent's folder, so
//                                                no agent reads or changes them; on this machine in either mode, as
//                                                the runner records them (computer-record.ts). In Mode 2 each finished
//                                                file then goes to the run's disk (recordingsKey, beside work/) and
//                                                leaves this machine
//                                                (recordings-disk.ts), so a server apart from its runner reads it
// <agent> is the id in lower case, a dash, and 16 hex digits of the id's SHA-256, so ids that differ only in case never
// share a folder on a disk that folds case.
//
// A Workspace takes paths relative to its root only. relativeSegments is the rule both backends check them by. A tool
// call's path (absolute, or relative to the folder's name the model knows) becomes one by portPath: the one mapping
// from a model's path to the port's, for the tools (pi-env.ts) and the tool gate alike. A text a person or a model
// reads names the folder relative to itself, never by this server's data directory (workspaceRelative).
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { ID } from "../validate.js";
import { foldedName } from "./folded.js";
import { WorkspaceError } from "./workspace.js";

/** The disk's folder under the data directory: everything the agents make. */
export const DISK_DIR = "disk";

/** Only the seven kinds of files the server keeps on switched Archil disks use this prefix. Local paths always keep their original keys. */
export const SERVER_FOLDER = "server";
export function serverKey(key: string, switched: boolean): string {
  return switched && !key.startsWith(`${SERVER_FOLDER}/`) ? `${SERVER_FOLDER}/${key}` : key;
}

function checkId(id: string, what: "agent" | "run"): string {
  if (typeof id !== "string" || !ID.test(id)) throw new Error(`${JSON.stringify(id)} is not a ${what} id (letters, digits, ".", "_" and "-", starting with a letter or digit, at most 128)`);
  return id;
}

/** An agent's folder's name on the disk: its id in lower case, a dash, and 16 hex digits of the id's SHA-256. */
export const agentDirName = (agentId: string): string =>
  `${checkId(agentId, "agent").toLowerCase()}-${createHash("sha256").update(agentId, "utf8").digest("hex").slice(0, 16)}`;

/** Agent `agentId`'s folder: `<data>/disk/agents/<agent>`. */
export const agentFolder = (dataDir: string, agentId: string): string => join(dataDir, DISK_DIR, "agents", agentDirName(agentId));

/** Agent `agentId`'s folder as a key from a disk's root: `agents/<agent>`. */
export const agentKey = (agentId: string): string => `agents/${agentDirName(agentId)}`;

/** Run `runId`'s folder as a key from a disk's root: `agents/<agent>/runs/<run>/work` (an Archil workspace's root). */
export const runKey = (agentId: string, runId: string): string => `agents/${agentDirName(agentId)}/runs/${checkId(runId, "run")}/work`;

/** Run `runId`'s folder, the root of its Workspace: `<data>/disk/agents/<agent>/runs/<run>/work`. */
export const runFolder = (dataDir: string, agentId: string, runId: string): string => join(dataDir, DISK_DIR, runKey(agentId, runId));

/** The recordings folder's name: the data folder's, the one beside a run's folder on a disk, and the run files route's
 *  path to a run's. */
export const RECORDINGS = "recordings";

/** Run `runId`'s recordings on this machine: `<data>/recordings/<agent>/<run>`. */
export const recordingsFolder = (dataDir: string, agentId: string, runId: string): string => join(agentRecordingsFolder(dataDir, agentId), checkId(runId, "run"));

/** The recordings of every run of agent `agentId` on this machine. */
export const agentRecordingsFolder = (dataDir: string, agentId: string): string => join(dataDir, RECORDINGS, agentDirName(agentId));

/** Run `runId`'s recordings as a key from a disk's root, beside its folder: `agents/<agent>/runs/<run>/recordings`. */
export const recordingsKey = (agentId: string, runId: string): string => `${posix.dirname(runKey(agentId, runId))}/${RECORDINGS}`;

/** Agent `agentId`'s home as a key from a disk's root: `agents/<agent>/home`. */
export const homeKey = (agentId: string): string => `agents/${agentDirName(agentId)}/home`;

/** Agent `agentId`'s home, the root of its home Workspace: `<data>/disk/agents/<agent>/home`. */
export const agentHomeFolder = (dataDir: string, agentId: string): string => join(dataDir, DISK_DIR, homeKey(agentId));

/** EXPERIMENTAL (runner/pane-loop.ts): agent `agentId`'s workspace as a key from a disk's root,
 *  `agents/<agent>/workspace`: the one folder each pane of the agent mounts in place of its run's, so the agent's work
 *  (its repository's checkout) outlives each run. */
export const agentWorkspaceKey = (agentId: string): string => `agents/${agentDirName(agentId)}/workspace`;

/** Agent `agentId`'s workspace on this machine: `<data>/disk/agents/<agent>/workspace`. */
export const agentWorkspaceFolder = (dataDir: string, agentId: string): string => join(dataDir, DISK_DIR, agentWorkspaceKey(agentId));

/** Immutable source bundles, private to the server and outside every run's tool root. */
export const sourceSnapshotsKey = (agentId: string): string => `agents/${agentDirName(agentId)}/source-snapshots`;
export const sourceSnapshotsFolder = (dataDir: string, agentId: string): string => join(dataDir, DISK_DIR, sourceSnapshotsKey(agentId));

/** A run's source placement receipt, beside work/ so its tools cannot rewrite the admission proof. */
export const sourceRunControlKey = (agentId: string, runId: string): string => `agents/${agentDirName(agentId)}/runs/${checkId(runId, "run")}/source-control`;
export const sourceRunControlFolder = (dataDir: string, agentId: string, runId: string): string => join(dataDir, DISK_DIR, sourceRunControlKey(agentId, runId));

/** The start of the name of a run's own folder under a machine's temporary folder (runTempFolder); the run's id follows. */
export const RUN_TEMP_PREFIX = "agentrun-workflow-";

/** Run `runId`'s own folder under `root`, a machine's temporary folder: a workflow run's work folder where its server keeps
 *  no run folder on this machine (runner/workflow-spec.ts tempWorkFolderOf; runner/workflow-temp.ts removes it). */
export const runTempFolder = (root: string, runId: string): string => join(root, `${RUN_TEMP_PREFIX}${checkId(runId, "run")}`);

/** Run `runId`'s scratch folder on this machine: `<data>/scratch/<agent>/<run>`. Outside the disk, so no Workspace
 *  holds it, in either mode. */
export const scratchFolder = (dataDir: string, agentId: string, runId: string): string =>
  join(dataDir, "scratch", agentDirName(agentId), checkId(runId, "run"));

/** Where a run's scratch folder goes, whole, in one rename under the scratch's hold, to be removed once the hold is let
 *  go: `<data>/scratch-aside` (0700). Beside `<data>/scratch`, on the same file system, so the move is one rename. */
export const scratchAsideFolder = (dataDir: string): string => join(dataDir, "scratch-aside");

/** Where a run is marked whose scratch was cleared with no word that an earlier claim's processes had ended
 *  (runner/cli-run-spec.ts markLeft): `<data>/scratch-left/<run>` (0700), an empty file, outside every run's own folders. */
export const scratchLeftFolder = (dataDir: string): string => join(dataDir, "scratch-left");

/**
 * The segments of relative path `path`: "" and "." are the root itself (no segments). Anything that could name a place
 * outside the root, or name one place two ways, is ESCAPE: an absolute path, a "." or ".." segment, an empty segment
 * ("a//b", "a/"), a backslash, or a NUL.
 */
export function relativeSegments(path: string): string[] {
  const refuse = (why: string): never => { throw new WorkspaceError("ESCAPE", `${JSON.stringify(path)} ${why}: a workspace path is relative to its root and stays in it`, { path: String(path) }); };
  if (typeof path !== "string") return refuse("is not a string");
  if (path === "" || path === ".") return [];
  if (path.includes("\0")) return refuse("holds a NUL");
  if (path.includes("\\")) return refuse("holds a backslash");
  if (path.startsWith("/")) return refuse("is absolute");
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "") refuse("has an empty segment");
    if (segment === "." || segment === "..") refuse(`has a "${segment}" segment`);
  }
  return segments;
}

/** The segments of grep's `skip` (GrepOptions skip), checked as every path is (relativeSegments): a folder below the
 *  root. "" and "." name the root, and a grep that skips the root would answer nothing, so they are REFUSED. */
export function skipSegments(skip: string): string[] {
  const segments = relativeSegments(skip);
  if (segments.length === 0) throw new WorkspaceError("REFUSED", `grep's skip ${JSON.stringify(skip)} names the root: it names a folder below the root, never the root itself`, { path: skip });
  return segments;
}

/** `path` checked by relativeSegments and joined again: "" for the root. */
export const relativePath = (path: string): string => relativeSegments(path).join("/");

/** The agent's own configuration in a run's folder, its skills among it: only the server lays it, from the revision.
 *  A run's tools never write it, and a moved project never carries a run's copy of it into later runs. */
export const AGENTS_DIR = ".agents";

/** Whether the relative path `path` is AGENTS_DIR or under it, as a filesystem that folds case or Unicode
 *  compatibility forms, or drops trailing dots and spaces (".AGENTS", ".agents."), would resolve it. */
export function underAgents(path: string): boolean {
  return foldedName(path.split("/")[0] ?? "") === AGENTS_DIR;
}

/**
 * `text` with the folder's absolute names taken out. A nested path reads as a relative path, e.g. `notes/a.md` for
 * `<work>/notes/a.md`. The folder itself reads `.`. A path beside it reads `../x` (pi's tools resolve a relative path
 * before they refuse it). Pi's refusal ("<path>: outside the workspace <work>") names no directory.
 * `works` are the folder's names (as the environment names it and as the
 * kernel resolves it: they differ under a symlinked directory). For a refusal, an error, and a write's or edit's result;
 * a read's result is the file's own text and is never changed.
 */
export function workspaceRelative(text: string, works: readonly string[]): string {
  const escape = (path: string) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A name counts only where a path starts (not inside a longer one), and, unless a "/" follows, where it ends (a quote, a
  // space, a separator or the text's end).
  const start = "(?<![\\w./~-])";
  const end = "(?![^'\"\\s,;:)\\]])";
  let out = text;
  // Longest first, so a name inside another is taken out before the outer one could take its prefix.
  for (const work of [...new Set(works)].filter((w) => w.length > 1).sort((a, b) => b.length - a.length)) {
    const name = `${start}${escape(work)}`;
    out = out
      .replace(new RegExp(`outside the workspace ${name}${end}`, "g"), "outside the workspace")
      .replace(new RegExp(`${name}/`, "g"), "")
      .replace(new RegExp(`${name}${end}`, "g"), ".");
    const parent = dirname(work);
    if (parent.length > 1) out = out.replace(new RegExp(`${start}${escape(parent)}/`, "g"), "../").replace(new RegExp(`${start}${escape(parent)}${end}`, "g"), "..");
  }
  return out;
}

/** `path` as the kernel resolves it, or itself when it cannot be resolved. */
export const realOf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Where every computer mounts a run's folder, and so the name a model in one knows it by. */
export const COMPUTER_ROOT = "/workspace";

/**
 * `given`, a path a tool call gave, as the port's relative path ("" for the folder itself), or undefined when it leaves
 * the folder. `names` are the folder's absolute names: the first is the working directory a relative path is resolved
 * against (lexically, posix: no link is read), and each names the same folder (the folder's path here, COMPUTER_ROOT in a
 * computer). `~` and a `file:` URL leave it.
 */
export function portPath(given: string, names: readonly string[]): string | undefined {
  if (typeof given !== "string" || names.length === 0 || /^(~|file:)/.test(given) || given.includes("\0")) return undefined;
  const abs = posix.resolve(names[0]!, given);
  for (const name of names.map((name) => posix.resolve(name))) {
    if (abs === name) return "";
    if (abs.startsWith(`${name}/`)) return abs.slice(name.length + 1);
  }
  return undefined;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
/** `path` and the spellings pi looks a macOS name up by: a narrow no-break space before AM/PM, decomposed accents, a curly
 *  apostrophe, and both of these. */
const macSpellings = (path: string): string[] => {
  const decomposed = path.normalize("NFD");
  return [path, path.replace(/ (AM|PM)\./gi, "\u202F$1."), decomposed, path.replace(/'/g, "\u2019"), decomposed.replace(/'/g, "\u2019")];
};
/**
 * Every spelling of `given` pi's file tools may open, each once: as written first, which is the only one write takes, then
 * those read and edit look for when no file is there (pi-durable's tools/path-utils, which its package does not export).
 * A leading `@` stays. A `file:` URL is answered as written alone: portPath refuses one in any spelling. A test holds this
 * to pi's own, so a pi upgrade that changes it fails there.
 */
export const piToolPaths = (given: string): string[] =>
  given.startsWith("file://") ? [given] : [...new Set([...macSpellings(given), ...macSpellings(given.replace(UNICODE_SPACES, " "))])];

/** Only the runner and server use this directory, beside the run's other records. */
export const packsKey = (agentId: string, runId: string): string =>
  serverKey(`${posix.dirname(runKey(agentId, runId))}/packs`, true);
