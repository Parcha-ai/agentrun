// A run's files as they leave the runner: what its Mode 2 Workspace writes to the run's disk, or into the computer that
// mounts it, and what a synced folder's sync lands on the disk (synced-folder.ts), cut of every value the runner's
// redactor holds before it is sent. The run's tools, its MCP's files, its uploads and a big write a run's own process
// pulls in pieces (runner/big-writes.ts) all write through the Workspace openRunWorkspace hands the claim, so all are cut.
//
// - UTF-8 text (a string, or bytes that decode as UTF-8 and hold no NUL) is written with each place a held value stands,
//   in each form the held rule finds (requestCut), put as "[redacted]", and the rest of the file as it was.
// - Any other file is written as it is when its bytes hold no held value in those forms, as UTF-16, or in its percent or
//   base64 runs decoded (bytesHold); one that does is refused (REFUSED): cutting bytes would break the file, and
//   writing it would send the value.
// - A refusal names the file by position ("the file being written"), never by its path.
// - An append is read joined to the last bytes sent to its file (by a write, a create or an append, through this
//   Workspace): one that completes a held value split across them is refused, so the file never holds it. Each file's
//   writes, creates, appends and removes run one at a time, so two appends started together read each other's bytes.
// - A synced folder's file too large for the sync to hand whole (it streams it, SyncSink.putStream) is checked as it
//   streams, each piece read joined to the last bytes before it, and refused when it holds a held value, text or not: it
//   is never held whole to be cut in place. Nothing lands at its path from a refused stream.
// - Text that still holds a held value after those cuts, in a form no cut in place covers (some of its letters
//   percent-encoded), is refused as such a file is, never written as "[redacted]" whole.
// - A path that holds a held value is refused before anything is sent, in words that do not repeat it.
// - A redactor that does not know its values (a caller's own) cannot cut in place: a file it would change is refused.
//
// What the runner never sees is not cut here: a file a command writes on a computer's Archil mount or in Archil's
// serverless exec goes from there to the disk. A value split across two files, or across two puts of a sync, is found
// in neither. Reads, stats, lists, greps, removes and exec go as they are: exec must, since a checkout hands a token's
// header to its command on stdin (pr-checkout.ts).
import { fail, type FolderMeta, type Result } from "@parcha/agentrun-computer";
import { bytesHold, fileReadBudget, HeldLeft, type Redact, requestCut } from "../runner/redact.js";
import type { FolderStore } from "./synced-folder.js";
import { type Workspace, WorkspaceError } from "./workspace.js";

/** What a write to a path that holds a held value is refused in. It does not repeat the path. */
export const HELD_PATH_WORDS = "the path names a value the runner keeps secret, so nothing was written there: name the file without it";
/** How a refusal names the file it refuses: by position, never by its path, which may hold a value in a form no check
 *  reads. */
export const REFUSED_FILE = "the file being written";
/** What a write of a file that is not UTF-8 text and holds a held value is refused in, after REFUSED_FILE. */
export const HELD_BINARY_WORDS = "is not UTF-8 text and holds a value the runner keeps secret, so it was not written to the run's folder";
/** What a write of text that holds a held value no cut in place covers is refused in, after REFUSED_FILE. */
export const HELD_LEFT_WORDS = "holds a value the runner keeps secret in a form that can't be cut where it stands, so it was not written to the run's folder";
/** What a synced file streamed in pieces that holds a held value is refused in, after REFUSED_FILE. */
export const HELD_STREAM_WORDS = "is too large to cut where it stands and holds a value the runner keeps secret, so it was not written to the run's folder";
/** What an append that completes a held value with the bytes before it in its file is refused in, after REFUSED_FILE. */
export const HELD_JOIN_WORDS = "would hold a value the runner keeps secret, split between this append and what was written before it, so it was not appended";

/** How many of a file's last bytes an append is read joined to: enough for a held value's longest form (each character
 *  of it percent-encoded as UTF-8, or JSON-escaped), at most TAIL_MAX. A redactor that does not know its values: TAIL_MAX. */
const TAIL_MAX = 64 * 1024;
const tailOf = (redact: Redact): number => {
  const values = redact.heldValues?.();
  return values === undefined ? TAIL_MAX : Math.min(TAIL_MAX, Math.max(0, ...values.map((value) => Buffer.byteLength(value) * 9 + 16)));
};
/** How many files' last bytes are kept, the oldest let go first (an append to one let go reads them from the file). */
const TAILS_KEPT = 1024;
/** What a run's folder's Workspace and those attached from it share: each file's kept last bytes, and its last call. */
type HeldFolder = { readonly tails: Map<string, Buffer>; readonly turns: Map<string, Promise<unknown>> };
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
  const text = requestCut(redact, { keep: false, left: "throw", readBudget: fileReadBudget });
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
    /** True when bytes read one to a character hold a held value (bytesHold). */
    holds: (latin1: string): boolean => !none() && bytes(latin1),
    /** True when `path` holds a held value. */
    path: (path: string): boolean => !none() && cutOr(text, path) !== path,
    /** `data` cut, or the words it is refused in. */
    data: (data: Uint8Array | string): { readonly data: Uint8Array | string } | { readonly refused: string } => {
      if (none()) return { data };
      const left = { refused: HELD_LEFT_WORDS };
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
      return bytes(latin1) ? { refused: HELD_BINARY_WORDS } : { data };
    },
  };
}

/** `ws` with what it sends cut of every value `redact` holds: its writes, creates and appends cut, a file that is not
 *  text and holds one refused, a path that holds one refused, and the same of the Workspace its attach hands back and of
 *  the store its syncStore hands. Reads, lists, exec and the rest go to `ws` as they are. */
export function heldFilesWorkspace(ws: Workspace, redact: Redact, shared: HeldFolder = { tails: new Map(), turns: new Map() }): Workspace {
  const cuts = heldCuts(redact);
  const refuse = (words: string): never => {
    throw new WorkspaceError("REFUSED", `${REFUSED_FILE} ${words}`, { words });
  };
  const pathChecked = (path: string): void => {
    if (cuts.path(path)) throw new WorkspaceError("REFUSED", HELD_PATH_WORDS, { words: HELD_PATH_WORDS });
  };
  const cutFor = (path: string, data: Uint8Array | string): Uint8Array | string => {
    pathChecked(path);
    const got = cuts.data(data);
    if ("refused" in got) return refuse(got.refused);
    return got.data;
  };
  /** The last bytes sent to each file through this Workspace or one attached from it (tailOf), so an append is read
   *  joined to them. */
  const { tails, turns } = shared;
  const bytesOf = (data: Uint8Array | string): Buffer => (typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  const keepTail = (path: string, sent: Buffer): void => {
    tails.delete(path);
    tails.set(path, Buffer.from(sent.subarray(Math.max(0, sent.length - tailOf(redact)))));
    for (const [old] of tails) {
      if (tails.size <= TAILS_KEPT) break;
      tails.delete(old);
    }
  };
  /** The last bytes of file `path` (tailOf): the ones kept as sent, else read from the file itself (one this Workspace
   *  never wrote, or whose kept bytes were let go past TAILS_KEPT); none where nothing is there. */
  const tailFor = async (path: string): Promise<Buffer> => {
    const kept = tails.get(path);
    if (kept !== undefined) return kept;
    const at = await ws.stat(path);
    if (at?.kind !== "file" || at.size === 0) return Buffer.alloc(0);
    const length = tailOf(redact);
    return Buffer.from(await ws.read(path, { offset: Math.max(0, at.size - length), length }));
  };
  /** `data` cut for an append to `path`, refused when, joined to `tail` (the file's last bytes), it completes a held
   *  value. */
  const appendFor = (path: string, data: Uint8Array | string, tail: Buffer): Buffer => {
    const sent = bytesOf(cutFor(path, data));
    if (tail.length) {
      const join = Buffer.concat([tail, sent.subarray(0, tailOf(redact))]);
      const got = cuts.data(join);
      if ("refused" in got || got.data !== join) refuse(HELD_JOIN_WORDS);
    }
    return sent;
  };
  /** The last call to change each file (turns, shared with an attached Workspace), so the next waits for it: a file's
   *  check, its send and its tail's update run one at a time, and two appends started together each read the other's
   *  bytes. A failed call lets the next run. */
  const inTurn = <T>(path: string, call: () => Promise<T>): Promise<T> => {
    const before = turns.get(path);
    const mine = before === undefined ? call() : before.then(call, call);
    turns.set(path, mine);
    const done = (): void => void (turns.get(path) === mine && turns.delete(path));
    mine.then(done, done);
    return mine;
  };
  const writeNew = ws.writeNew?.bind(ws);
  const syncStore = ws.syncStore?.bind(ws);
  return {
    read: (path, range) => ws.read(path, range),
    write: (path, data) => inTurn(path, async () => {
      const sent = cutFor(path, data);
      await ws.write(path, sent);
      keepTail(path, bytesOf(sent));
    }),
    ...(writeNew
      ? {
          writeNew: (path: string, data: Uint8Array | string) => inTurn(path, async () => {
            const sent = cutFor(path, data);
            const made = await writeNew(path, sent);
            if (made) keepTail(path, bytesOf(sent));
            return made;
          }),
        }
      : {}),
    append: (path, data) => inTurn(path, async () => {
      // The path first: a path that holds a value is refused before the file's last bytes are asked for.
      pathChecked(path);
      const tail = await tailFor(path);
      const sent = appendFor(path, data, tail);
      await ws.append(path, sent);
      keepTail(path, Buffer.concat([tail, sent]));
    }),
    stat: (path) => ws.stat(path),
    list: (dir) => ws.list(dir),
    mkdir: async (dir) => {
      pathChecked(dir);
      return ws.mkdir(dir);
    },
    grep: (pattern, options) => ws.grep(pattern, options),
    remove: (path, options) => inTurn(path, async () => {
      const removed = await ws.remove(path, options);
      for (const kept of [...tails.keys()]) if (kept === path || kept.startsWith(`${path}/`)) tails.delete(kept);
      return removed;
    }),
    exec: (argv, options) => ws.exec(argv, options),
    get process() {
      return ws.process;
    },
    mountSpec: () => ws.mountSpec(),
    // The computer mounts the same folder: its Workspace reads and keeps the same files' tails and turns.
    attach: async (computer, check) => heldFilesWorkspace(await ws.attach(computer, check), redact, shared),
    ...(syncStore ? { syncStore: () => heldFolderStore(syncStore(), redact) } : {}),
  };
}

/** `store` with what a sync lands cut as heldFilesWorkspace cuts a write: a put of text cut, one of a file that is not
 *  text and holds a held value refused, a file streamed in pieces that holds one refused (the store's own putStream
 *  kept, so a large file is never held whole), a path or a link that holds one refused, each refusal a Result in words,
 *  which the sync reports and sends again at the next (synced-folder.ts). */
export function heldFolderStore(store: FolderStore, redact: Redact): FolderStore {
  const cuts = heldCuts(redact);
  const refused = (): Result<void> => fail("refused", HELD_PATH_WORDS);
  const metaHolds = (meta: FolderMeta): boolean =>
    Object.keys(meta.modes).some(cuts.path) || Object.entries(meta.links).some(([path, target]) => cuts.path(path) || cuts.path(target));
  const { putStream } = store;
  return {
    put: async (path, body) => {
      if (cuts.path(path)) return refused();
      const got = cuts.data(body);
      if ("refused" in got) return fail("refused", `${REFUSED_FILE} ${got.refused}`);
      return store.put(path, typeof got.data === "string" ? Buffer.from(got.data, "utf8") : got.data);
    },
    // A file the sync streams (one larger than it hands whole): each piece read joined to the last bytes before it
    // (tailOf), so a value across two pieces is found; one that holds a value ends the stream, and nothing lands.
    ...(putStream === undefined
      ? {}
      : {
          putStream: async (path: string, size: number, chunks: AsyncIterable<Uint8Array>): Promise<Result<void>> => {
            if (cuts.path(path)) return refused();
            let held = false;
            async function* checked(): AsyncGenerator<Uint8Array> {
              let tail = Buffer.alloc(0);
              for await (const chunk of chunks) {
                const joined = Buffer.concat([tail, Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)]);
                if (cuts.holds(joined.toString("latin1"))) {
                  held = true;
                  throw new WorkspaceError("REFUSED", `${REFUSED_FILE} ${HELD_STREAM_WORDS}`, { words: HELD_STREAM_WORDS });
                }
                tail = Buffer.from(joined.subarray(Math.max(0, joined.length - tailOf(redact))));
                yield chunk;
              }
            }
            const streamRefused = (): Result<void> => fail("refused", `${REFUSED_FILE} ${HELD_STREAM_WORDS}`);
            try {
              const got = await putStream.call(store, path, size, checked());
              return held ? streamRefused() : got;
            } catch (error) {
              if (held) return streamRefused();
              throw error;
            }
          },
        }),
    mkdir: async (path) => (cuts.path(path) ? refused() : store.mkdir(path)),
    remove: (path, type) => store.remove(path, type),
    meta: async (meta) => (metaHolds(meta) ? refused() : store.meta(meta)),
    entries: (onPage) => store.entries(onPage),
    read: (path, size) => store.read(path, size),
    readMeta: () => store.readMeta(),
  };
}
