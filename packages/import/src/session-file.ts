// A session file opened to read. A plain file reads as it is. A file its source compressed reads as the bytes it holds:
// Codex compresses its older rollouts to rollout-*.jsonl.zst (Codex 0.172), and the readers read those bytes through the
// same handle, offsets and all. A compressed file is final (its source writes no more to it), so it is decompressed
// whole, once per change of the file. One that does not decompress (cut short, junk after its frame, not zstd) throws:
// a file that could not be read, never an empty session. node:zlib's zstd is marked experimental in Node 24 and prints
// no warning; it needs no dependency.
import { type FileHandle, open } from "node:fs/promises";
import { promisify } from "node:util";
import { type ZstdOptions, zstdDecompress } from "node:zlib";

const decompress = promisify(zstdDecompress);
/** Junk after the frame is a file cut or written wrong, not one to read the start of: Node 24.19 added the option (the
 *  engine floor has it), after the @types/node this builds with. */
const STRICT: ZstdOptions & { rejectGarbageAfterEnd: boolean } = { rejectGarbageAfterEnd: true };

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

/** The last few files decompressed, by path, with the file's identity when read: a read opens one several times (the
 *  check whether to go on from a cursor, a fork's first line, the read itself), and decompresses it once. */
const decompressed = new Map<string, { mark: string; bytes: Buffer }>();
const KEPT = 2;

async function bytesOf(handle: FileHandle, file: string, stats: { dev: number; ino: number; size: number; mtimeMs: number }): Promise<Buffer> {
  const mark = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  const kept = decompressed.get(file);
  if (kept?.mark === mark) return kept.bytes;
  const bytes = await decompress(await handle.readFile(), STRICT);
  decompressed.delete(file);
  decompressed.set(file, { mark, bytes });
  if (decompressed.size > KEPT) decompressed.delete(decompressed.keys().next().value!);
  return bytes;
}

/** Opens `file` to read: as itself, or, compressed, as the bytes it decompresses to. Rejects as open does, and for a
 *  compressed file that does not decompress. */
export async function openSession(file: string): Promise<SessionHandle> {
  const handle = await open(file, "r");
  if (!isCompressed(file)) return handle;
  try {
    const stats = await handle.stat();
    const bytes = await bytesOf(handle, file, stats);
    return {
      async read(buffer, offset, length, position) {
        const end = Math.min(bytes.length, position + length);
        return { bytesRead: position < end ? bytes.copy(buffer, offset, position, end) : 0 };
      },
      stat: async () => ({ dev: stats.dev, ino: stats.ino, size: bytes.length, mtimeMs: stats.mtimeMs }),
      close: async () => {},
    };
  } finally {
    await handle.close();
  }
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
