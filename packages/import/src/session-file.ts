// A session file opened to read. A plain file reads as it is. A file its source compressed reads as the bytes it holds:
// Codex compresses its older rollouts to rollout-*.jsonl.zst (Codex 0.172), and the readers read those bytes through the
// same handle, offsets and all. They are decompressed as they are read, never held whole (a real rollout holds over a
// GiB), so a read takes the same memory whatever the file's size. One that does not decompress (cut short, junk after
// its frame, not zstd), or that decompresses to more than MAX_RATIO times its own size, throws: a file that could not be
// read, never an empty session. node:zlib's zstd is marked experimental in Node 24 and prints no warning; it needs no
// dependency.
import { open } from "node:fs/promises";
import { pipeline } from "node:stream";
import { createZstdDecompress, type ZstdOptions } from "node:zlib";

/** Junk after the frame is a file cut or written wrong, not one to read the start of: Node 24.19 added the option (the
 *  engine floor has it), after the @types/node this builds with. */
const STRICT: ZstdOptions & { rejectGarbageAfterEnd: boolean } = { rejectGarbageAfterEnd: true, chunkSize: 256 * 1024 };

/** The most a compressed file may decompress to, as a multiple of its own size (and never less than MIN_CAP): Codex's
 *  rollouts decompress to some 4 times their size (28 at most, on 2,900 of them). Past it, the file is one built to
 *  inflate, and it is not read. */
export const MAX_RATIO = 1024;
const MIN_CAP = 64 * 2 ** 20;

/** A compressed session file's suffix after the plain one's (rollout-*.jsonl.zst). */
export const COMPRESSED = ".zst";
export const isCompressed = (file: string): boolean => file.endsWith(COMPRESSED);
/** The plain file's name a compressed file holds (rollout-*.jsonl for rollout-*.jsonl.zst); a plain one's own. */
export const plainName = (file: string): string => (isCompressed(file) ? file.slice(0, -COMPRESSED.length) : file);

/** What a reader asks of an open session file: bytes at a position, its identity and length, and closing it. A
 *  compressed file's size is its decompressed length; its device, inode and times are the file's. */
export type SessionHandle = {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  stat(): Promise<{ dev: number; ino: number; size: number; mtimeMs: number }>;
  close(): Promise<void>;
};

type Stats = { dev: number; ino: number; size: number; mtimeMs: number };

/** `file`'s bytes decompressed, chunk by chunk from its start, failing past `cap` bytes. Each pass opens the file itself
 *  (the one `stats` describe, or it fails), so ending one early, as a read before its position does, closes that pass's
 *  file alone. */
async function inflate(file: string, stats: Stats, cap: number): Promise<AsyncIterator<Buffer>> {
  const handle = await open(file, "r");
  try {
    const now = await handle.stat();
    if (now.dev !== stats.dev || now.ino !== stats.ino) throw new Error("the file was replaced while it was read");
  } catch (error) {
    await handle.close();
    throw error;
  }
  const out = createZstdDecompress(STRICT);
  pipeline(handle.createReadStream({ start: 0 }), out, () => {});
  const chunks = out[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let total = 0;
  return {
    async next() {
      const step = await chunks.next();
      if (!step.done) {
        total += step.value.length;
        if (total > cap) {
          out.destroy();
          throw new RangeError(`decompresses to more than ${cap} bytes (${MAX_RATIO} times its size)`);
        }
      }
      return step;
    },
    async return() {
      out.destroy();
      return { done: true, value: undefined };
    },
  };
}

/** The decompressed lengths of the last files measured, by path, with the file's identity when measured: a read opens
 *  one several times (the check whether to go on from a cursor, a fork's first line, the read itself). */
const lengths = new Map<string, { mark: string; size: number }>();
const KEPT = 16_384;

async function lengthOf(file: string, stats: Stats, cap: number): Promise<number> {
  const mark = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  const kept = lengths.get(file);
  if (kept?.mark === mark) return kept.size;
  let size = 0;
  const chunks = await inflate(file, stats, cap);
  for (let step = await chunks.next(); !step.done; step = await chunks.next()) size += step.value.length;
  lengths.delete(file);
  lengths.set(file, { mark, size });
  if (lengths.size > KEPT) lengths.delete(lengths.keys().next().value!);
  return size;
}

/** Session files held in memory, by the name memoryFile gave each: read as a file of those bytes, never the disk's. */
const inMemory = new Map<string, Buffer>();
let memoryFiles = 0;

/** `bytes` as a session file every reader reads by `name` (its last part says the file's kind, as a file's name does),
 *  until `drop`: a transcript a caller holds and no disk does (serve's pane timeline reads a pane's mirrored transcript
 *  so). The file is a name of this process's alone, under a prefix no path on disk has. */
export function memoryFile(name: string, bytes: Uint8Array): { file: string; drop: () => void } {
  const file = `memory:${++memoryFiles}/${name}`;
  inMemory.set(file, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return { file, drop: () => void inMemory.delete(file) };
}

/** A handle on bytes held in memory, as a file of them reads. */
const memoryHandle = (bytes: Buffer): SessionHandle => ({
  read: async (buffer, offset, length, position) => ({ bytesRead: position >= bytes.length ? 0 : bytes.copy(buffer, offset, position, Math.min(bytes.length, position + length)) }),
  stat: async () => ({ dev: 0, ino: 0, size: bytes.length, mtimeMs: 0 }),
  close: async () => undefined,
});

/** Opens `file` to read: as itself, or, compressed, as the bytes it decompresses to; one memoryFile named, as its bytes.
 *  Rejects as open does, and for a compressed file that does not decompress or decompresses past its cap. */
export async function openSession(file: string): Promise<SessionHandle> {
  const held = inMemory.get(file);
  if (held) return memoryHandle(held);
  const handle = await open(file, "r");
  if (!isCompressed(file)) return handle;
  let stats: Stats;
  try {
    stats = await handle.stat();
  } finally {
    await handle.close();
  }
  const cap = Math.max(MIN_CAP, stats.size * MAX_RATIO);
  const size = await lengthOf(file, stats, cap);
  // Reads go forward, so one pass serves them: `at` is where `chunk` starts in the decompressed bytes. A read before it
  // starts the pass over. One read at a time, in the order asked.
  let chunks: AsyncIterator<Buffer> | undefined;
  let chunk: Buffer = Buffer.alloc(0);
  let at = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const readAt = async (buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> => {
    if (!chunks || position < at) {
      await chunks?.return?.();
      chunks = undefined;
      chunks = await inflate(file, stats, cap);
      chunk = Buffer.alloc(0);
      at = 0;
    }
    // As a file's read: the bytes asked for, fewer only at the end.
    let bytesRead = 0;
    while (bytesRead < length) {
      const want = position + bytesRead;
      if (want >= at + chunk.length) {
        const step = await chunks.next();
        if (step.done) break;
        at += chunk.length;
        chunk = step.value;
        continue;
      }
      const from = want - at;
      bytesRead += chunk.copy(buffer, offset + bytesRead, from, Math.min(chunk.length, from + length - bytesRead));
    }
    return { bytesRead };
  };
  return {
    read(buffer, offset, length, position) {
      const result = queue.then(() => readAt(buffer, offset, length, position));
      queue = result.catch(() => {});
      return result;
    },
    stat: async () => ({ dev: stats.dev, ino: stats.ino, size, mtimeMs: stats.mtimeMs }),
    close: async () => {
      await queue;
      await chunks?.return?.();
    },
  };
}

/** A session file's length as its readers read it: a compressed one's decompressed. */
export async function sessionSize(file: string): Promise<number> {
  const handle = await openSession(file);
  try {
    return (await handle.stat()).size;
  } finally {
    await handle.close();
  }
}
