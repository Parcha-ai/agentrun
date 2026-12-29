// The run's side of a write bigger than a channel frame (runner/big-writes.ts has the runner's): a Workspace a run's
// process holds by handle from its runner, with a write or a create (writeNew) of more than one piece handed to the
// runner's pieced write, which pulls the bytes from here a piece at a time. The run's folder attached to a computer (its
// runner attaches it: the attach crosses the channel, and the attached Workspace comes back by handle) is pieced the same
// way, through the runner's pieced writes on that attached Workspace: web_save's download into a folder a computer mounts
// is a create of up to SAVE_MAX_BYTES. A read whose answer is more than a frame holds (one read may return READ_MAX) is made
// here too, as ranges of one piece each. Kept apart from the runner's side so the run's Workspace (archil-claim.ts) needs
// nothing of the runner's.
import type { AttachableComputer, MountCheck } from "./attach.js";
import { until } from "../until.js";
import { READ_MAX, type Workspace, WorkspaceError } from "./workspace.js";

/** The run's bytes from `offset`, `length` of them: what the runner pulls. */
export type PullPiece = (offset: number, length: number) => Promise<Uint8Array>;
/** A pieced write of `size` bytes at `path`, pulled through `pull`, under `signal`. */
export type WritePieces = (path: string, size: number, pull: PullPiece, signal?: AbortSignal) => Promise<void>;
/** A pieced create (Workspace.writeNew): whether it made the file. */
export type CreatePieces = (path: string, size: number, pull: PullPiece, signal?: AbortSignal) => Promise<boolean>;
/** What the runner hands beside a Workspace: its pieced write, its pieced create where the Workspace has writeNew, its
 *  attach of the Workspace to a computer (the attached Workspace, with the pieced writes on it), the piece size it
 *  pulls (a write of more is pieced), and the most bytes one read's answer carries (a read of more is made in pieces). */
export type Pieces = {
  readonly write: WritePieces;
  readonly writeNew?: CreatePieces;
  readonly attach?: (computer: AttachableComputer, check: MountCheck) => Promise<{ readonly workspace: Workspace; readonly pieces?: Pieces }>;
  readonly piece: number;
  readonly answer: number;
};

/** Runs `work` once no other work of the same turns is under way, or never when `signal` aborts while it waits. */
type InTurn = <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

/** Turns taken one after another, in the order asked for. One that fails ends its turn like one that doesn't, and one
 *  that waits is let go with its `signal`'s reason when that aborts; the one under way keeps its turn until it ends. */
function turns(): InTurn {
  let last: Promise<void> | undefined;
  return async (work, signal) => {
    const before = last;
    let end!: () => void;
    const mine = new Promise<void>((resolve) => { end = resolve; });
    // Over once its own work is and all before it: one let go while it waits never lets the next one in early.
    const over: Promise<void> = Promise.all([before, mine]).then(() => { if (last === over) last = undefined; });
    last = over;
    try {
      if (before) await (signal ? until(before, signal) : before);
      return await work();
    } finally {
      end();
    }
  };
}

/** `remote` (a runner's Workspace held by handle in a run's process: a plain object of its stand-ins, as the channel
 *  decodes it) with a write or a create of more than `pieces.piece` bytes made through the runner's pieced one, under
 *  `signal`: the runner pulls it a piece at a time. A smaller one is one call, as before. A read whose answer is over
 *  `pieces.answer` is made a piece at a time (readPieced), one such read after another: `inTurn` is the turn they share,
 *  with the attached Workspace's too. One that waits is let go when `signal` aborts, or its caller's own (a tool call's,
 *  which a stop of the run aborts). Its attach is the runner's pieced attach, so the attached Workspace is pieced the
 *  same way. No `pieces` (a runner that hands none): `remote` itself. */
export function piecedWorkspace(remote: Workspace, pieces: Pieces | undefined, signal?: AbortSignal, inTurn: InTurn = turns()): Workspace {
  if (!pieces || typeof pieces.write !== "function" || !Number.isSafeInteger(pieces.piece) || pieces.piece < 1) return remote;
  const { write: writePieces, writeNew: createPieces, attach: attachPieced, piece, answer } = pieces;
  /** `data` as the bytes the runner pulls, when it is more than one piece; undefined when it goes as one call. */
  const pulled = (data: Uint8Array | string): { size: number; pull: PullPiece } | undefined => {
    const over = typeof data === "string" ? Buffer.byteLength(data, "utf8") > piece : data.length > piece;
    if (!over) return undefined;
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const pull: PullPiece = async (offset, length) => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bytes.length) throw new RangeError("a piece past the write's bytes");
      return bytes.subarray(offset, offset + length);
    };
    return { size: bytes.length, pull };
  };
  /** The size of `path`'s answer to a read when it is made in pieces, with the file as stat has it; undefined when one call
   *  makes it: one answer holds it, it is over the cap (the backend's own refusal, which carries no bytes), or there is no
   *  file to stat's look (the backend's own words). */
  const inPieces = async (path: string, offset: number, length: number | undefined) => {
    const file = await remote.stat(path);
    if (file?.kind !== "file") return undefined;
    const there = Math.max(0, file.size - offset);
    const size = Math.min(length ?? there, there);
    return size <= answer || size > READ_MAX ? undefined : { size, file };
  };
  /** Workspace.read with its result and errors, and no answer over a frame. The first call asks for one piece: less than
   *  that is the whole result, so a small read is one call. A larger one that one answer holds is asked for whole, so a
   *  file still being written to is read as it stands. One past that waits its turn, and is read a piece at a time into
   *  one buffer, between two looks at the file: one that changed in between is refused, never two versions joined. The
   *  limit is stat's own: a change that keeps the file's size and its time, as the backend gives it, goes unseen. */
  const readPieced: Workspace["read"] = async (path, asked) => {
    // The caller's signal ends its wait here, and never crosses the channel.
    const { signal: caller, ...range } = asked ?? {};
    const { offset = 0, length } = range;
    // One piece or less, or a range the backend refuses in its own words.
    const larger = length === undefined || (Number.isSafeInteger(length) && length > piece && length <= READ_MAX);
    if (!larger || !Number.isSafeInteger(offset) || offset < 0) return remote.read(path, range);
    {
      const first = await remote.read(path, { offset, length: piece });
      if (first.length < piece) return first;
    }
    if (!(await inPieces(path, offset, length))) return remote.read(path, range);
    return inTurn(async () => {
      // Looked at again: it may have changed while this read waited.
      const made = await inPieces(path, offset, length);
      if (!made) return remote.read(path, range);
      const { size, file: before } = made;
      const changed = () => new WorkspaceError("UNAVAILABLE", `${JSON.stringify(path)} changed while it was read: read it again`, { path });
      const bytes = new Uint8Array(size);
      // From the first piece again: the one above was read before the look at the file.
      for (let at = 0; at < size; at += piece) {
        const want = Math.min(piece, size - at);
        const got = await remote.read(path, { offset: offset + at, length: want });
        if (got.length !== want) throw changed();
        bytes.set(got, at);
      }
      const after = await remote.stat(path);
      if (after?.kind !== "file" || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw changed();
      return bytes;
    }, caller && signal ? AbortSignal.any([caller, signal]) : caller ?? signal);
  };
  const writeNew = remote.writeNew;
  return {
    ...remote,
    read: readPieced,
    async write(path: string, data: Uint8Array | string): Promise<void> {
      const big = pulled(data);
      if (!big) return remote.write(path, data);
      return writePieces(path, big.size, big.pull, signal);
    },
    ...(typeof writeNew === "function" && typeof createPieces === "function"
      ? {
          async writeNew(path: string, data: Uint8Array | string): Promise<boolean> {
            const big = pulled(data);
            if (!big) return writeNew(path, data);
            return createPieces(path, big.size, big.pull, signal);
          },
        }
      : {}),
    ...(typeof attachPieced === "function"
      ? {
          async attach(computer: AttachableComputer, check: MountCheck): Promise<Workspace> {
            const attached = await attachPieced(computer, check);
            return piecedWorkspace(attached.workspace, attached.pieces, signal, inTurn);
          },
        }
      : {}),
  };
}
