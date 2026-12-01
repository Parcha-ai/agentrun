// A run's files as they leave the runner: what its Mode 2 Workspace writes to the run's disk, or into the computer that
// mounts it, and what a synced folder's sync lands on the disk (synced-folder.ts), cut of every value the runner's
// redactor holds before it is sent. The run's tools, its MCP's files, its uploads and a big write a run's own process
// pulls in pieces (runner/big-writes.ts) all write through the Workspace openRunWorkspace hands the claim, so all are cut.
//
// - UTF-8 text (a string, or bytes that decode as UTF-8 and hold no NUL) is written with each place a held value stands,
//   in each form the held rule finds (requestCut), put as "[redacted]", and the rest of the file as it was.
// - Any other file is written as it is when its bytes hold no held value in those forms; one that does is refused
//   (REFUSED), in words that name the file: cutting bytes would break the file, and writing it would send the value.
// - Text that still holds a held value after those cuts, in a form no cut in place covers (some of its letters
//   percent-encoded), is refused as such a file is, never written as "[redacted]" whole.
// - A path that holds a held value is refused before anything is sent, in words that do not repeat it.
// - A redactor that does not know its values (a caller's own) cannot cut in place: a file it would change is refused.
//
// What the runner never sees is not cut here: a file a command writes on a computer's Archil mount or in Archil's
// serverless exec goes from there to the disk. A value split across two appends is not found in either.
import { fail, type FolderMeta, type Result } from "@parcha/agentrun-computer";
import { bytesHold, HeldLeft, type Redact, requestCut } from "../runner/redact.js";
import type { FolderStore } from "./synced-folder.js";
import { type Workspace, WorkspaceError } from "./workspace.js";

/** What a write to a path that holds a held value is refused in. It does not repeat the path. */
export const HELD_PATH_WORDS = "the path names a value the runner keeps secret, so nothing was written there: name the file without it";
/** What a write of a file that is not UTF-8 text and holds a held value is refused in, after the file's name. */
export const HELD_BINARY_WORDS = "is not UTF-8 text and holds a value the runner keeps secret, so it was not written to the run's folder";
/** What a write of text that holds a held value no cut in place covers is refused in, after the file's name. */
export const HELD_LEFT_WORDS = "holds a value the runner keeps secret in a form that can't be cut where it stands, so it was not written to the run's folder";

const show = (path: string): string => JSON.stringify(path === "" ? "." : path);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `data` as text when it is UTF-8 with no NUL, else undefined. */
function textOf(data: Uint8Array): string | undefined {
  if (data.includes(0)) return undefined;
  try {
    return utf8.decode(data);
  } catch {
    return undefined;
  }
}

/** The cuts of one redactor for what a run writes: `path` when a path holds a held value, `data` for what is written. */
function heldCuts(redact: Redact) {
  const text = requestCut(redact, { keep: false, left: "throw" });
  const bytes = bytesHold(redact);
  const none = (): boolean => redact.heldValues?.().length === 0;
  /** `cut(of)`, or undefined when it holds a value no cut in place covers. */
  const cutOr = (cut: (of: string) => string, of: string): string | undefined => {
    try {
      return cut(of);
    } catch (error) {
      if (error instanceof HeldLeft) return undefined;
      throw error;
    }
  };
  return {
    /** True when `path` holds a held value. */
    path: (path: string): boolean => !none() && cutOr(text, path) !== path,
    /** `data` cut, or the words it is refused in. */
    data: (path: string, data: Uint8Array | string): { readonly data: Uint8Array | string } | { readonly refused: string } => {
      if (none()) return { data };
      const left = { refused: `${show(path)} ${HELD_LEFT_WORDS}` };
      if (typeof data === "string") {
        const cut = cutOr(text, data);
        return cut === undefined ? left : { data: cut };
      }
      const asText = textOf(data);
      if (asText !== undefined) {
        const cut = cutOr(text, asText);
        return cut === undefined ? left : { data: cut === asText ? data : Buffer.from(cut, "utf8") };
      }
      const latin1 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1");
      return bytes(latin1) ? { refused: `${show(path)} ${HELD_BINARY_WORDS}` } : { data };
    },
  };
}

/** `ws` with what it sends cut of every value `redact` holds: its writes, creates and appends cut, a file that is not
 *  text and holds one refused, a path that holds one refused, and the same of the Workspace its attach hands back and of
 *  the store its syncStore hands. Reads, lists, exec and the rest go to `ws` as they are. */
export function heldFilesWorkspace(ws: Workspace, redact: Redact): Workspace {
  const cuts = heldCuts(redact);
  const pathChecked = (path: string): void => {
    if (cuts.path(path)) throw new WorkspaceError("REFUSED", HELD_PATH_WORDS, { words: HELD_PATH_WORDS });
  };
  const cutFor = (path: string, data: Uint8Array | string): Uint8Array | string => {
    pathChecked(path);
    const got = cuts.data(path, data);
    if ("refused" in got) throw new WorkspaceError("REFUSED", got.refused, { path, words: got.refused.slice(show(path).length + 1) });
    return got.data;
  };
  const writeNew = ws.writeNew?.bind(ws);
  const syncStore = ws.syncStore?.bind(ws);
  return {
    read: (path, range) => ws.read(path, range),
    write: async (path, data) => ws.write(path, cutFor(path, data)),
    ...(writeNew ? { writeNew: async (path: string, data: Uint8Array | string) => writeNew(path, cutFor(path, data)) } : {}),
    append: async (path, data) => ws.append(path, cutFor(path, data)),
    stat: (path) => ws.stat(path),
    list: (dir) => ws.list(dir),
    mkdir: async (dir) => {
      pathChecked(dir);
      return ws.mkdir(dir);
    },
    grep: (pattern, options) => ws.grep(pattern, options),
    remove: (path, options) => ws.remove(path, options),
    exec: (argv, options) => ws.exec(argv, options),
    get process() {
      return ws.process;
    },
    mountSpec: () => ws.mountSpec(),
    attach: async (computer, check) => heldFilesWorkspace(await ws.attach(computer, check), redact),
    ...(syncStore ? { syncStore: () => heldFolderStore(syncStore(), redact) } : {}),
  };
}

/** `store` with what a sync lands cut as heldFilesWorkspace cuts a write: a put of text cut, one of a file that is not
 *  text and holds a held value refused, a path or a link that holds one refused, each refusal a Result in words, which
 *  the sync reports and sends again at the next (synced-folder.ts). */
export function heldFolderStore(store: FolderStore, redact: Redact): FolderStore {
  const cuts = heldCuts(redact);
  const refused = (): Result<void> => fail("refused", HELD_PATH_WORDS);
  const metaHolds = (meta: FolderMeta): boolean =>
    Object.keys(meta.modes).some(cuts.path) || Object.entries(meta.links).some(([path, target]) => cuts.path(path) || cuts.path(target));
  return {
    put: async (path, body) => {
      if (cuts.path(path)) return refused();
      const got = cuts.data(path, body);
      if ("refused" in got) return fail("refused", got.refused);
      return store.put(path, typeof got.data === "string" ? Buffer.from(got.data, "utf8") : got.data);
    },
    mkdir: async (path) => (cuts.path(path) ? refused() : store.mkdir(path)),
    remove: (path, type) => store.remove(path, type),
    meta: async (meta) => (metaHolds(meta) ? refused() : store.meta(meta)),
    entries: () => store.entries(),
    read: (path, size) => store.read(path, size),
    readMeta: () => store.readMeta(),
  };
}
