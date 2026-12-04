// A run's process reads its journal from its runner over the run's channel (run-channel.ts), one call a read. A paged
// read is kept within the channel's frame page by page (run-child-host.ts pagedWithin), but one record can be larger than
// a frame by itself with no large write of its own (a document is read as its base and every change since, so one changed
// a little at a time comes back whole), and a read of one record is not paged at all (entry, document, submission). So an answer past what one page may hold does not cross as one answer:
// the runner keeps its serialized bytes and answers a stand-in of their length and a pull, and the run's process pulls
// them a piece at a time into one buffer of that length and reads the answer from it (readWhole). Nothing about the
// stored record changes; only how it crosses.
//
// The runner holds each such answer in memory until its last piece is pulled, its run's channel ends, or no piece was
// asked for in READ_PIECE_MS, whichever is first, and holds at most READ_MAX bytes of them for a run at once. One answer
// past READ_MAX is not held: its read fails in words naming its size (FrameTooLarge, as a page past the frame did).
import { deserialize } from "node:v8";
import { FrameTooLarge, TurnTooLarge } from "./run-channel.js";
import type { LoopEnd } from "./loop-contract.js";
import type { JournalReads } from "../store/store.js";

const MIB = 1024 * 1024;
/** The most bytes one answer pulled in pieces may have, and the most a run's held answers may come to at once. */
export const READ_MAX = 256 * MIB;
/** The most bytes one piece carries: at most a quarter of the channel's frame (pieceOf), so a piece and its envelope
 *  always cross. */
export const READ_PIECE_BYTES = 8 * MIB;
/** How long the runner keeps an answer no piece of which was asked for. */
export const READ_PIECE_MS = 60_000;

/** The key a stand-in of an answer pulled in pieces is marked by. */
const PIECED = "\u0000agentrun-pieced-read";

/** What crosses in place of an answer too large for one: its serialized length, the most one pull may ask, and the pull. */
export interface PiecedRead {
  readonly [PIECED]: true;
  readonly size: number;
  readonly piece: number;
  readonly pull: (offset: number, length: number) => Promise<Uint8Array>;
}

/** A run's answers held for its process to pull: `hold` the serialized bytes of one, `close` when its channel ends. */
export interface HeldReads {
  hold(bytes: Uint8Array): PiecedRead;
  close(): void;
}

/** The most one piece may carry over a channel whose frame is `frame` bytes. */
export function pieceOf(frame: number): number {
  return Math.max(1, Math.min(READ_PIECE_BYTES, Math.floor(frame / 4)));
}

/** The answers one run's runner holds for its process: each let go once its last piece is pulled, after `idleMs` with no
 *  pull, or at `close`. */
export function heldReads(frame: number, options: { readonly max?: number; readonly idleMs?: number } = {}): HeldReads {
  const max = options.max ?? READ_MAX;
  const idleMs = options.idleMs ?? READ_PIECE_MS;
  const piece = pieceOf(frame);
  const live = new Set<{ bytes: Uint8Array | undefined; timer: ReturnType<typeof setTimeout> | undefined }>();
  let held = 0;
  let closed = false;
  const letGo = (entry: { bytes: Uint8Array | undefined; timer: ReturnType<typeof setTimeout> | undefined }) => {
    if (!entry.bytes) return;
    held -= entry.bytes.length;
    entry.bytes = undefined;
    clearTimeout(entry.timer);
    live.delete(entry);
  };
  return {
    hold(bytes) {
      if (closed) throw new FrameTooLarge("the run's channel ended before its read could be answered");
      if (bytes.length > max) throw new FrameTooLarge(`one record of ${bytes.length} bytes is larger than the ${max} a read may carry`);
      if (held + bytes.length > max) throw new FrameTooLarge(`a read of ${bytes.length} bytes is past what the run's process may hold in pieces at once (${held} of ${max} held)`);
      const entry: { bytes: Uint8Array | undefined; timer: ReturnType<typeof setTimeout> | undefined } = { bytes, timer: undefined };
      const arm = () => {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => letGo(entry), idleMs);
        entry.timer.unref?.();
      };
      held += bytes.length;
      live.add(entry);
      arm();
      const size = bytes.length;
      return {
        [PIECED]: true,
        size,
        piece,
        pull: async (offset: number, length: number) => {
          const whole = entry.bytes;
          if (!whole) throw new RangeError("the read's answer was let go before this piece was asked for");
          if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1 || length > piece || offset + length > size) {
            throw new RangeError(`a piece of a read is within its ${size} bytes and at most ${piece} long, not ${length} at ${offset}`);
          }
          // A view of the held bytes: node:v8 serializes a view as its own bytes alone, not its buffer.
          const out = whole.subarray(offset, offset + length);
          if (offset + length === size) letGo(entry);
          else arm();
          return out;
        },
      };
    },
    close() {
      closed = true;
      for (const entry of [...live]) letGo(entry);
    },
  };
}

function isPieced(answer: unknown): answer is PiecedRead {
  return typeof answer === "object" && answer !== null && (answer as Record<string, unknown>)[PIECED] === true;
}

/** The answer a read crossed as: itself, or the one its stand-in's pieces make, pulled in order into one buffer. */
export async function readWhole(answer: unknown): Promise<unknown> {
  if (!isPieced(answer)) return answer;
  const { size, piece, pull } = answer;
  if (!Number.isSafeInteger(size) || size < 1 || size > READ_MAX || !Number.isSafeInteger(piece) || piece < 1 || typeof pull !== "function") {
    throw new RangeError("a read answered in pieces names its size, its piece and its pull");
  }
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += piece) {
    const length = Math.min(piece, size - at);
    const got = await pull(at, length);
    if (!(got instanceof Uint8Array) || got.length !== length) throw new RangeError(`a piece of a read was not the ${length} bytes asked at ${at}`);
    bytes.set(got, at);
  }
  return deserialize(bytes);
}

/** A commit of the run's journal as its process sends it (`send`): one the channel refused as past its frame (a turn with
 *  several full-size images, every tool result's text being bounded) fails as TurnTooLarge, in words naming its bytes and
 *  the frame, so the run ends saying so. Measured by the channel as it sends it: nothing is serialized twice. */
export async function commitWithin<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof FrameTooLarge && typeof error.bytes === "number" && typeof error.frame === "number") {
      throw new TurnTooLarge(`turn result too large (${error.bytes} bytes, frame ${error.frame})`);
    }
    throw error;
  }
}

/** The claim's start as the run's process answers it (run-child.ts): `start`'s end, unless a commit of the claim was
 *  refused as past the frame (`refused`, commitWithin's TurnTooLarge). That failed the run's Session (pi: any commit error
 *  is final), so the loop ends interrupted or throws in the Session's words ("Session failed after a storage error"):
 *  either way the start answers the TurnTooLarge, so the run ends saying what was too large. Any other end stands. */
export async function startAnswer(start: Promise<LoopEnd>, refused: () => TurnTooLarge | undefined): Promise<LoopEnd> {
  let end: LoopEnd;
  try {
    end = await start;
  } catch (error) {
    throw refused() ?? error;
  }
  const tooLarge = refused();
  if (tooLarge && end.state === "interrupted") throw tooLarge;
  return end;
}

/** A journal's reads for run `runId` as its process makes them: each `call(read, args)` to the runner with the arguments
 *  the caller gave but its context (the runner reads with its own: run-child-host.ts readOf), its answer read whole. */
export function journalReaderOf(runId: string, call: (read: string, args: unknown[]) => Promise<unknown>): JournalReads {
  const read = async (method: string, ...args: unknown[]) => (await readWhole(await call(method, args))) as never;
  return {
    runId,
    conversation: (id) => read("conversation", id),
    scanConversations: (query, limit, cursor) => read("scanConversations", query, limit, cursor),
    entry: ((...args: unknown[]) => (args.length >= 3 ? read("entry", args[0], args[1]) : read("entry", args[0]))) as JournalReads["entry"],
    findLatestHeadMarker: (conversation, at) => read("findLatestHeadMarker", conversation, at),
    scanEntries: (query, limit, cursor) => read("scanEntries", query, limit, cursor),
    task: (id) => read("task", id),
    scanTasks: (query, limit, cursor) => read("scanTasks", query, limit, cursor),
    submission: (id) => read("submission", id),
    scanSubmissions: (query, limit, cursor) => read("scanSubmissions", query, limit, cursor),
    submissionByRequest: (conversation, request) => read("submissionByRequest", conversation, request),
    findDocument: (address, at) => read("findDocument", address, at),
    document: ((address: unknown, at: unknown) => read("document", address, at)) as JournalReads["document"],
    scanDocuments: ((query: unknown, limit: unknown, cursor: unknown) => read("scanDocuments", query, limit, cursor)) as JournalReads["scanDocuments"],
    commitsAfter: (after, limit) => read("commitsAfter", after, limit),
    close: async () => {},
  };
}
