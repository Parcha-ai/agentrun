// Serve's own lines (the runner's log and its metric lines, its gauge, the computer janitor's and the computer log, the
// template eval's progress) and where they are written. Node writes stdout and stderr synchronously when they are
// regular files: a line to a file on a disk that stalls (a starved disk under a busy machine's other writes) holds the
// process's one thread for as long as the disk takes, and with it every timer of the process, a runner's renew and its
// claim's loss deadline among them. So when this process's stdout or stderr is a regular file, its lines go to the fd
// from the thread pool, one write in flight at a time, from a queue of at most LINE_QUEUE_BYTES: a line that does not
// fit is dropped and counted, and once there is room again one line says how many were dropped. The queue is written
// out synchronously when the process exits (a fatal path's last line included), and a caller's close flushes it within
// its own bound (flushLines).
//
// A terminal or a pipe keeps Node's own stream, looked up at each line (console.log, console.error): a pipe's writes
// are already asynchronous, and a test in this process that reads console or the stream sees every line as before.
import fs from "node:fs";
import { logLine } from "./print.js";

/** The most bytes a fd's queue holds, the write in flight included. */
export const LINE_QUEUE_BYTES = 4 * 1024 * 1024;
/** The most bytes one write takes from the queue. */
const BATCH_BYTES = 64 * 1024;
/** How long a close waits for the lines still queued to be written (flushLines): a runner's, before its caller goes on
 *  or exits. What is left then is written as the process exits. */
export const LINES_FLUSH_MS = 2_000;
/** How long a write the fd answered EAGAIN (a non-blocking fd that is full) waits before it is tried again. */
const AGAIN_MS = 20;

/** The writes a LineWriter makes: fs.write and fs.writeSync, looked up at each call, unless a test hands its own. */
export interface FdWrites {
  write(fd: number, buffer: Buffer, done: (error: NodeJS.ErrnoException | null, written: number) => void): void;
  writeSync(fd: number, buffer: Buffer): number;
}

const FS_WRITES: FdWrites = {
  write: (fd, buffer, done) => fs.write(fd, buffer, 0, buffer.length, null, (error, written) => done(error, written)),
  writeSync: (fd, buffer) => fs.writeSync(fd, buffer),
};

export interface LineWriter {
  /** Queues `line` and a newline; dropped (and counted) when the queue has no room for it. */
  line(line: string): void;
  /** Resolves true once every line queued so far is written, or false `boundMs` from now if some still wait. */
  flush(boundMs: number): Promise<boolean>;
  /** Writes what is queued synchronously, the write in flight left to the thread pool (the process is exiting). */
  drainSync(): void;
  /** Lines dropped and not said yet. */
  readonly dropped: number;
}

/** A writer of lines to `fd` off the event loop (see the top of this file). `writes` and `maxBytes`: a test's. */
export function lineWriter(fd: number, { writes = FS_WRITES, maxBytes = LINE_QUEUE_BYTES }: { writes?: FdWrites; maxBytes?: number } = {}): LineWriter {
  const queue: Buffer[] = [];
  /** Bytes queued, the write in flight included. */
  let bytes = 0;
  let inFlight: Buffer | undefined;
  let dropped = 0;
  /** The fd refused for good (closed, its reader gone): every line from then is dropped unsaid. */
  let broken = false;
  let emptied: (() => void)[] = [];
  const settle = () => {
    if (bytes > 0) return;
    const waiting = emptied;
    emptied = [];
    for (const resolve of waiting) resolve();
  };
  const pump = () => {
    if (inFlight || queue.length === 0 || broken) return;
    let size = 0;
    let count = 0;
    while (count < queue.length && (count === 0 || size + queue[count]!.length <= BATCH_BYTES)) size += queue[count++]!.length;
    const chunk = count === 1 ? queue.shift()! : Buffer.concat(queue.splice(0, count), size);
    send(chunk);
  };
  const send = (chunk: Buffer) => {
    inFlight = chunk;
    let answered = false;
    const done = (error: NodeJS.ErrnoException | null, written: number) => {
      if (answered) return;
      answered = true;
      if (error?.code === "EAGAIN") {
        setTimeout(() => send(chunk), AGAIN_MS).unref();
        return;
      }
      if (error) {
        // EPIPE, EBADF and the like: the fd is gone, and so is everything queued for it.
        broken = true;
        inFlight = undefined;
        queue.length = 0;
        bytes = 0;
        settle();
        return;
      }
      bytes -= written;
      inFlight = undefined;
      if (written < chunk.length) {
        send(chunk.subarray(written));
        return;
      }
      settle();
      pump();
    };
    try {
      writes.write(fd, chunk, done);
    } catch (error) {
      done(error as NodeJS.ErrnoException, 0);
    }
  };
  const push = (buffer: Buffer) => {
    queue.push(buffer);
    bytes += buffer.length;
  };
  const droppedLine = () => Buffer.from(`${logLine("log_lines_dropped", { lines: dropped })}\n`);
  return {
    line(line) {
      if (broken) return;
      const buffer = Buffer.from(`${line}\n`);
      const said = dropped > 0 ? droppedLine() : undefined;
      if (bytes + buffer.length + (said?.length ?? 0) > maxBytes) {
        dropped += 1;
        return;
      }
      if (said) {
        push(said);
        dropped = 0;
      }
      push(buffer);
      pump();
    },
    flush(boundMs) {
      if (bytes === 0 || broken) return Promise.resolve(true);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), boundMs);
        timer.unref();
        emptied.push(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    },
    drainSync() {
      if (broken) return;
      if (dropped > 0) {
        queue.push(droppedLine());
        dropped = 0;
      }
      const left = Buffer.concat(queue.splice(0));
      bytes = inFlight?.length ?? 0;
      let at = 0;
      try {
        while (at < left.length) at += writes.writeSync(fd, left.subarray(at));
      } catch {
        // A fd that cannot take it now (EAGAIN, gone): the process is exiting, and what is left is lost.
      }
    },
    get dropped() {
      return dropped;
    },
  };
}

/** Each of this process's fds (1, 2) as its lines go: a LineWriter when it is a regular file, else null (Node's stream). */
const writers = new Map<number, LineWriter | null>();
let exitHooked = false;

const writerFor = (fd: number): LineWriter | null => {
  let writer = writers.get(fd);
  if (writer !== undefined) return writer;
  let file = false;
  try {
    file = fs.fstatSync(fd).isFile();
  } catch {
    // No such fd: Node's stream says what it says.
  }
  writer = file ? lineWriter(fd) : null;
  writers.set(fd, writer);
  if (writer && !exitHooked) {
    exitHooked = true;
    // Whatever ends the process (its own exit, process.exit, a throw no one caught) writes what is still queued.
    process.on("exit", () => {
      for (const each of writers.values()) each?.drainSync();
    });
  }
  return writer;
};

/** A line of serve's on stdout. */
export function outLine(line: string): void {
  const writer = writerFor(1);
  if (writer) writer.line(line);
  else console.log(line);
}

/** A line of serve's on stderr. */
export function errLine(line: string): void {
  const writer = writerFor(2);
  if (writer) writer.line(line);
  else console.error(line);
}

/** Resolves once every line queued for stdout and stderr is written, or `boundMs` from now (false) if some still wait. */
export async function flushLines(boundMs: number): Promise<boolean> {
  const flushed = await Promise.all([...writers.values()].map((writer) => writer?.flush(boundMs) ?? true));
  return flushed.every(Boolean);
}
