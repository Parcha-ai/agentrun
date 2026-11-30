// The run's side of a write bigger than a channel frame (runner/big-writes.ts has the runner's): a Workspace a run's
// process holds by handle from its runner, with a write or a create (writeNew) of more than one piece handed to the
// runner's pieced write, which pulls the bytes from here a piece at a time. The run's folder attached to a computer (its
// runner attaches it: the attach crosses the channel, and the attached Workspace comes back by handle) is pieced the same
// way, through the runner's pieced writes on that attached Workspace: web_save's download into a folder a computer mounts
// is a create of up to SAVE_MAX_BYTES. Kept apart from the runner's side so the run's Workspace (archil-claim.ts) needs
// nothing of the runner's.
import type { AttachableComputer, MountCheck } from "./attach.js";
import type { Workspace } from "./workspace.js";

/** The run's bytes from `offset`, `length` of them: what the runner pulls. */
export type PullPiece = (offset: number, length: number) => Promise<Uint8Array>;
/** A pieced write of `size` bytes at `path`, pulled through `pull`, under `signal`. */
export type WritePieces = (path: string, size: number, pull: PullPiece, signal?: AbortSignal) => Promise<void>;
/** A pieced create (Workspace.writeNew): whether it made the file. */
export type CreatePieces = (path: string, size: number, pull: PullPiece, signal?: AbortSignal) => Promise<boolean>;
/** What the runner hands beside a Workspace: its pieced write, its pieced create where the Workspace has writeNew, its
 *  attach of the Workspace to a computer (the attached Workspace, with the pieced writes on it), and the piece size it
 *  pulls (a write of more is pieced). */
export type Pieces = {
  readonly write: WritePieces;
  readonly writeNew?: CreatePieces;
  readonly attach?: (computer: AttachableComputer, check: MountCheck) => Promise<{ readonly workspace: Workspace; readonly pieces?: Pieces }>;
  readonly piece: number;
};

/** `remote` (a runner's Workspace held by handle in a run's process: a plain object of its stand-ins, as the channel
 *  decodes it) with a write or a create of more than `pieces.piece` bytes made through the runner's pieced one, under
 *  `signal`: the runner pulls it a piece at a time. A smaller one is one call, as before. Its attach is the runner's
 *  pieced attach, so the attached Workspace is pieced the same way. No `pieces` (a runner that hands none): `remote`
 *  itself. */
export function piecedWorkspace(remote: Workspace, pieces: Pieces | undefined, signal?: AbortSignal): Workspace {
  if (!pieces || typeof pieces.write !== "function" || !Number.isSafeInteger(pieces.piece) || pieces.piece < 1) return remote;
  const { write: writePieces, writeNew: createPieces, attach: attachPieced, piece } = pieces;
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
  const writeNew = remote.writeNew;
  return {
    ...remote,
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
            return piecedWorkspace(attached.workspace, attached.pieces, signal);
          },
        }
      : {}),
  };
}
