// A run's process reads its journal from its runner over the run's channel (run-channel.ts), one call a read. A paged
// read is kept within the channel's frame page by page (run-child-host.ts pagedWithin), but one record can be larger than
// a frame by itself with no large write of its own (a document is read as its base and every change since, so one changed
// a little at a time comes back whole), and a read of one record is not paged at all (entry, document, submission). So an answer past what one page may hold does not cross as one answer:
// the runner keeps its serialized bytes and answers a stand-in of their length and a pull, and the run's process pulls
// them a piece at a time into one buffer of that length and reads the answer from it (readWhole). Nothing about the
// stored record changes; only how it crosses.
//
// The runner holds each such answer in memory until its last piece is pulled, its run's channel ends, or no piece was
// asked for in READ_PIECE_MS, whichever is first. It holds at most READ_MAX bytes of them for a run at once, and
// RUNNER_READ_MAX for all its runs. A read with no room under either waits for answers to be let go (READ_ROOM_MS at
// most), so reads at once do not end a claim; one still without room after that fails as ReadsBusy: its claim ends and
// the run is claimed again with a backoff, up to READS_BUSY_TRIES claims in a row (runner.ts), then fails as reads-busy.
// One answer past READ_MAX is not held: its read fails in words naming its size (FrameTooLarge, as a page past the frame
// did), since every read of that record would.
import { deserialize } from "node:v8";
import { FrameTooLarge, TurnTooLarge } from "./run-channel.js";
import type { LoopEnd } from "./loop-contract.js";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { JournalReads, ServedJournalReads } from "../store/store.js";

const MIB = 1024 * 1024;
/** The most bytes one answer pulled in pieces may have, and the most a run's held answers may come to at once. */
export const READ_MAX = 256 * MIB;
/** The most bytes one piece carries: at most a quarter of the channel's frame (pieceOf), so a piece and its envelope
 *  always cross. */
export const READ_PIECE_BYTES = 8 * MIB;
/** How long the runner keeps an answer no piece of which was asked for. */
export const READ_PIECE_MS = 60_000;
/** The most bytes of such answers one runner holds for all its runs at once: four reads of READ_MAX. */
export const RUNNER_READ_MAX = 4 * READ_MAX;
/** How long a read with no room for its answer waits for held answers to be let go: twice an answer's idle time, so
 *  every answer held when it started has been pulled or let go by then unless its process is still pulling it. */
export const READ_ROOM_MS = 2 * READ_PIECE_MS;

/** A read whose answer found no room among the answers held, the run's or its runner's, within READ_ROOM_MS: that read
 *  is refused (its process's Session with it), and the claim ends; the run is claimed again with a backoff, up to
 *  READS_BUSY_TRIES claims in a row on one runner (runner.ts), then it fails as reads-busy. */
export class ReadsBusy extends RangeError {
  override name = "ReadsBusy";
}

/** Bytes held against a bound, the bytes of answers waiting for room under it (`waited`: each already serialized, so
 *  in memory too), and the wakes of those waiting: one a run's (heldReads), one its runner's. */
export interface ReadRoom {
  readonly max: number;
  held: number;
  waited: number;
  readonly waiting: Set<() => void>;
}

export function readRoom(max: number): ReadRoom {
  return { max, held: 0, waited: 0, waiting: new Set() };
}

/** The room every run's answers on this runner share (pageCapOf's default). */
export const RUNNER_READS: ReadRoom = readRoom(RUNNER_READ_MAX);

const freed = (room: ReadRoom, bytes: number) => {
  room.held -= bytes;
  for (const wake of [...room.waiting]) wake();
};

/** The key a stand-in of an answer pulled in pieces is marked by. */
const PIECED = "\u0000agentrun-pieced-read";

/** What crosses in place of an answer too large for one: its serialized length, the most one pull may ask, and the pull. */
export interface PiecedRead {
  readonly [PIECED]: true;
  readonly size: number;
  readonly piece: number;
  readonly pull: (offset: number, length: number) => Promise<Uint8Array>;
}

/** A run's answers held for its process to pull: `hold` the serialized bytes of one (once there is room for them),
 *  `close` when its channel ends. */
export interface HeldReads {
  hold(bytes: Uint8Array): Promise<PiecedRead>;
  close(): void;
}

/** The most one piece may carry over a channel whose frame is `frame` bytes. */
export function pieceOf(frame: number): number {
  return Math.max(1, Math.min(READ_PIECE_BYTES, Math.floor(frame / 4)));
}

/** The answers one run's runner holds for its process: each let go once its last piece is pulled, after `idleMs` with no
 *  pull, or at `close`. At most `max` bytes of them at once, and at most the `runner` room's for all the runner's runs: a
 *  read past either waits up to `roomMs` for room, then fails as ReadsBusy. */
export function heldReads(frame: number, options: { readonly max?: number; readonly idleMs?: number; readonly roomMs?: number; readonly runner?: ReadRoom } = {}): HeldReads {
  const max = options.max ?? READ_MAX;
  const idleMs = options.idleMs ?? READ_PIECE_MS;
  const roomMs = options.roomMs ?? READ_ROOM_MS;
  const runner = options.runner ?? RUNNER_READS;
  const own = readRoom(max);
  const piece = pieceOf(frame);
  const live = new Set<{ bytes: Uint8Array | undefined; timer: ReturnType<typeof setTimeout> | undefined }>();
  let closed = false;
  const ended = () => new FrameTooLarge("the run's channel ended before its read could be answered");
  const letGo = (entry: { bytes: Uint8Array | undefined; timer: ReturnType<typeof setTimeout> | undefined }) => {
    if (!entry.bytes) return;
    const length = entry.bytes.length;
    entry.bytes = undefined;
    clearTimeout(entry.timer);
    live.delete(entry);
    freed(own, length);
    freed(runner, length);
  };
  const fits = (length: number) => own.held + length <= own.max && runner.held + length <= runner.max;
  /** Room for `length` more bytes under both bounds, waited for until `roomMs` from now, and taken (both rooms' `held`)
   *  in the same step that found it, so no other read finds the same room. The bytes waiting count against the runner's
   *  `waited`, at most its `max`: past that the read is refused at once, so what waits is bounded as what is held. */
  const room = async (length: number) => {
    if (!fits(length)) {
      if (runner.waited + length > runner.max) {
        throw new ReadsBusy(`a read of ${length} bytes found no room among the answers not yet pulled (the run's ${own.held} of ${own.max} bytes, the runner's ${runner.held} of ${runner.max}), and ${runner.waited} bytes already wait for it; read it again`);
      }
      runner.waited += length;
      try {
        const until = Date.now() + roomMs;
        while (!fits(length)) {
          if (closed) throw ended();
          const left = until - Date.now();
          if (left <= 0) {
            throw new ReadsBusy(`a read of ${length} bytes found no room in ${roomMs / 1000} s among the answers not yet pulled (the run's ${own.held} of ${own.max} bytes, the runner's ${runner.held} of ${runner.max}); read it again`);
          }
          await new Promise<void>((resolve) => {
            const wake = () => {
              clearTimeout(timer);
              own.waiting.delete(wake);
              runner.waiting.delete(wake);
              resolve();
            };
            const timer = setTimeout(wake, left);
            own.waiting.add(wake);
            runner.waiting.add(wake);
          });
        }
      } finally {
        runner.waited -= length;
      }
    }
    if (closed) throw ended();
    own.held += length;
    runner.held += length;
  };
  return {
    async hold(bytes) {
      if (closed) throw ended();
      if (bytes.length > max) throw new FrameTooLarge(`one record of ${bytes.length} bytes is larger than the ${max} a read may carry`);
      if (bytes.length > runner.max) throw new FrameTooLarge(`one record of ${bytes.length} bytes is larger than the ${runner.max} the runner may hold`);
      await room(bytes.length);
      if (closed) {
        freed(own, bytes.length);
        freed(runner, bytes.length);
        throw ended();
      }
      const entry: { bytes: Uint8Array | undefined; timer: ReturnType<typeof setTimeout> | undefined } = { bytes, timer: undefined };
      const arm = () => {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => letGo(entry), idleMs);
        entry.timer.unref?.();
      };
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
      for (const wake of [...own.waiting]) wake();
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

/** The claim's start as the run's process answers it (run-child.ts): `start`'s end, unless one of the claim's journal
 *  calls was refused (`refused`, the first): a commit past the frame (commitWithin's TurnTooLarge) or a read with no room
 *  for its answer (heldReads' ReadsBusy). Either failed the run's Session (pi: any storage error is final), so the loop
 *  ends interrupted or throws in the Session's words ("Session failed after a storage error"); the start throws the
 *  refusal instead, so the runner ends the claim by what was refused (runner.ts TURN_TOO_LARGE, READS_BUSY). Any other
 *  end stands. */
export async function startAnswer(start: Promise<LoopEnd>, refused: () => TurnTooLarge | ReadsBusy | undefined): Promise<LoopEnd> {
  let end: LoopEnd;
  try {
    end = await start;
  } catch (error) {
    throw refused() ?? error;
  }
  const refusal = refused();
  if (refusal && end.state === "interrupted") throw refusal;
  return end;
}

/** A journal's reads for run `runId` as its process makes them: each `call(read, args)` to the runner with the arguments
 *  the caller gave but its context (the runner reads with its own: run-child-host.ts readOf), its answer read whole. */
export function journalReaderOf(runId: string, call: (read: string, args: unknown[]) => Promise<unknown>): ServedJournalReads {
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
    // The process reads its own run's journal whole, so nothing asks this of it; one read an entry says the same.
    wholeEntries: async (ids) => {
      const out: EntryRecord[] = [];
      for (const id of ids) {
        const found = (await read("entry", id)) as { readonly entry: EntryRecord } | undefined;
        if (found) out.push(found.entry);
      }
      return out;
    },
    close: async () => {},
  };
}
