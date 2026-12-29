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
// are already asynchronous, and a test in this process that reads console or the stream sees every line as before. A
// pipe's writes wait in its stream while its reader is slow. A writer that can wait (a run's output, read by its runner:
// runner/output-lines.ts) asks errRoom first, and waits while a pipe holds LINE_QUEUE_BYTES of lines unwritten, or a
// file's queue holds OUTPUT_ROOM_BYTES: the rest of a file's queue is the runner's own lines', which never wait and so
// are never the ones a run's output pushes out.
//
// With OTLP logs on (otel/logs-on.ts: an OTLP endpoint is set), each line is also a log record at the level its caller
// says (LineLevel; a line its caller says is no log record, the runner's gauge, is not one), handed to otel/logs.ts,
// which this module loads at the process's first log line: off, it is never loaded. The lines written while it loads
// wait for it, at most SHIP_WAITING of them. A record never holds up its line, and its failure is never the line's.
import fs from "node:fs";
import type { LogShipper } from "./otel/logs.js";
import { logsOn } from "./otel/logs-on.js";
import { otelEnv } from "./otel/sentry-env.js";
import { logLine } from "./log-line.js";

/** The most bytes a fd's queue holds, the write in flight included. */
export const LINE_QUEUE_BYTES = 4 * 1024 * 1024;
/** The most bytes of a file's queue a writer that can wait fills (errRoom): half of it, the other half kept for the lines
 *  that never wait. */
export const OUTPUT_ROOM_BYTES = LINE_QUEUE_BYTES / 2;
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
  /** Bytes queued, the write in flight included (0: it holds nothing). */
  readonly queued: number;
  /** Undefined while fewer than `limit` bytes are queued (or the fd is gone); else a promise that resolves once fewer
   *  are, the same one for every caller while it waits. */
  room(limit: number): Promise<void> | undefined;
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
  /** Each limit a caller waits under (room), and its one wait. */
  const rooms = new Map<number, { wait: Promise<void>; resolve: () => void }>();
  const settle = () => {
    for (const [limit, { resolve }] of rooms) {
      if (bytes >= limit && !broken) continue;
      rooms.delete(limit);
      resolve();
    }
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
    get queued() {
      return bytes;
    },
    room(limit) {
      if (bytes < limit || broken) return undefined;
      let waiting = rooms.get(limit);
      if (!waiting) {
        let resolve!: () => void;
        const wait = new Promise<void>((done) => (resolve = done));
        rooms.set(limit, (waiting = { wait, resolve }));
      }
      return waiting.wait;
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

/** A log line's level, said by its caller: a runner writes its log to stderr, and it is `info` there too. */
export type LineLevel = "info" | "warn" | "error";

/** A line of serve's on stdout, and a log record at `level` (null: none, the line is no log record); `run`, the run a
 *  line in words is of (otel/logs.ts logRecordOf), puts its record in the run's trace. */
export function outLine(line: string, level: LineLevel | null = "info", run?: string): void {
  const writer = writerFor(1);
  if (writer) writer.line(line);
  else console.log(line);
  if (level) ship(line, level, run);
}

/** A log record of `line` at `level`, written to no stream: a line another thread already wrote to its stream (a held
 *  loop's stall profile, stall-profile.ts heldFd), exported once this thread can. */
export function shipLine(line: string, level: LineLevel): void {
  ship(line, level);
}

/** A line of serve's on stderr, and a log record at `level` (null: none, the line is no log record), as outLine's. */
export function errLine(line: string, level: LineLevel | null = "info", run?: string): void {
  const writer = writerFor(2);
  if (writer) writer.line(line);
  else console.error(line);
  if (level) ship(line, level, run);
}

/** Each stream's wait for room (errRoom): one at a time, however many writers wait on it. */
const roomWaits = new WeakMap<NodeJS.WritableStream, Promise<void>>();

/** Undefined when stderr can take more lines now; else a promise that resolves once it can. A pipe or a terminal (Node's
 *  stream) has none while LINE_QUEUE_BYTES or more of its lines are unwritten, and has it again when the stream drains or
 *  ends; a file has none while its queue holds OUTPUT_ROOM_BYTES, and has it again once the queue is written below that
 *  (or the fd is gone). Every writer that asks while it waits gets the same promise, so the stream holds one wait's
 *  listeners alone. */
export function errRoom(stream: NodeJS.WriteStream = process.stderr): Promise<void> | undefined {
  const file = stream === process.stderr ? writerFor(2) : null;
  if (file) return file.room(OUTPUT_ROOM_BYTES);
  if (stream.writableLength < LINE_QUEUE_BYTES || stream.destroyed) return undefined;
  const waiting = roomWaits.get(stream);
  if (waiting) return waiting;
  const wait = new Promise<void>((resolve) => {
    const done = () => {
      for (const event of ["drain", "close", "error"]) stream.off(event, done);
      roomWaits.delete(stream);
      resolve();
    };
    for (const event of ["drain", "close", "error"]) stream.once(event, done);
  });
  roomWaits.set(stream, wait);
  return wait;
}

/** A line of the runner's log (`agentrun-serve runner: <line>`) on stderr, a log record at info, as errLine writes it
 *  (`write`; a test hands its own). `run`: the run the line is of (a run's own words, posted or written to its stdout or
 *  stderr: run-child-host.ts childLoop), so its record is in that run's trace whatever the line says. Every runner's
 *  log a run's process loop is handed (runner/main.ts, runner/beside.ts) is this one. */
export function runnerLine(line: string, run?: string, write: typeof errLine = errLine): void {
  write(`agentrun-serve runner: ${line}`, "info", run);
}

/** The most log lines that wait for the logs exporter to load at a process's first line: past it a line is left out of
 *  the export (never off its stream), and how many were is said once it has loaded. */
const SHIP_WAITING = 1_000;

/** This process's log records: undefined until its first log line, null when logs are off (or failed to start). */
let shipping: { ready?: LogShipper; loading: Promise<LogShipper | undefined>; waiting: [string, LineLevel, number, string | undefined][]; left: number } | null | undefined;

/** This process's log records, started at its first line (or watch) when logs are on. */
const shippingNow = (): typeof shipping => (shipping === undefined ? (shipping = logsOn(otelEnv(process.env)) ? startShipping() : null) : shipping);

/** `line` as a log record at `level`, when logs are on: never throws, never waits. */
function ship(line: string, level: LineLevel, run?: string): void {
  try {
    const state = shippingNow();
    if (!state) return;
    if (state.ready) return state.ready.ship(line, level, Date.now(), run);
    if (state.waiting.length < SHIP_WAITING) state.waiting.push([line, level, Date.now(), run]);
    else state.left++;
  } catch {
    // A record that fails is never its line's failure, nor the process's.
  }
}

/** Whether the record of `line` (shipped after this) was taken by a collector (LogShipper.watch), until `stop`: false
 *  while logs are off, while its shipper loads (watched once it has loaded, before any export of it is answered), or
 *  with none. */
function watchLine(line: string): { taken(): boolean; stop(): void } {
  const none = { taken: () => false, stop: () => {} };
  let state: typeof shipping;
  try {
    state = shippingNow();
  } catch {
    return none;
  }
  if (!state) return none;
  if (state.ready) return state.ready.watch(line);
  let watch: { taken(): boolean; stop(): void } | undefined;
  let stopped = false;
  state.loading.then((shipper) => {
    if (!stopped) watch = shipper?.watch(line);
  }, () => undefined);
  return {
    taken: () => watch?.taken() ?? false,
    stop: () => {
      stopped = true;
      watch?.stop();
    },
  };
}

function startShipping(): NonNullable<typeof shipping> {
  const state: NonNullable<typeof shipping> = { waiting: [], left: 0, loading: Promise.resolve(undefined) };
  state.loading = import("./otel/logs.js")
    .then(({ otlpLogs }) => otlpLogs(otelEnv(process.env)))
    .catch(() => {
      // Its words go to the console, never back through a line here; the module's own error may hold a path, no key.
      console.warn("[otel] logs are off: their module did not load");
      return undefined;
    })
    .then((shipper) => {
      if (!shipper) {
        shipping = null;
        return undefined;
      }
      for (const [line, level, at, run] of state.waiting) shipper.ship(line, level, at, run);
      if (state.left > 0) console.warn(`[otel] ${state.left} log line${state.left === 1 ? " was" : "s were"} left out of the export while it started`);
      state.waiting = [];
      state.ready = shipper;
      return shipper;
    });
  return state;
}

/** Resolves true once every log record shipped so far is sent (or its export failed), or false `boundMs` from now if
 *  some still wait; true at once when logs are off. */
export async function flushLogRecords(boundMs: number): Promise<boolean> {
  const state = shipping;
  if (!state) return true;
  const late = Symbol("late");
  const deadline = Date.now() + boundMs;
  let timer: NodeJS.Timeout | undefined;
  try {
    const shipper = state.ready ?? (await Promise.race([state.loading, new Promise<typeof late>((resolve) => (timer = setTimeout(() => resolve(late), boundMs)))]));
    if (shipper === late) return false;
    return shipper ? await shipper.flush(Math.max(0, deadline - Date.now())) : true;
  } finally {
    clearTimeout(timer);
  }
}

/** How often a wait for a stream's buffer to empty looks again (streamWritten): Node says `drain` only after a write
 *  that found the buffer past its high-water mark, so a buffer under it empties without a word. */
const STREAM_LOOK_MS = 10;

/** Resolves true once `stream` (Node's stream: a pipe or a terminal) holds no bytes unwritten, or it closed or failed;
 *  false `boundMs` from now if it still holds some. A process that exits drops what its stream still holds. A stream
 *  that closes or fails while it holds bytes (its reader went away) writes no more of them: `lost` is told about how
 *  many, what it held at its last look (STREAM_LOOK_MS at most before its reader went: lines queued since then are not
 *  in it, and bytes its reader took since then are). */
export function streamWritten(stream: NodeJS.WritableStream & { writableLength: number; destroyed: boolean }, boundMs: number, lost?: (bytes: number) => void): Promise<boolean> {
  if (stream.writableLength === 0) return Promise.resolve(true);
  if (stream.destroyed) {
    lost?.(stream.writableLength);
    return Promise.resolve(true);
  }
  const deadline = Date.now() + boundMs;
  let seen = stream.writableLength;
  return new Promise((resolve) => {
    let look: NodeJS.Timeout | undefined;
    const done = (written: boolean) => {
      clearTimeout(look);
      for (const [event, listener] of listeners) stream.off(event, listener);
      resolve(written);
    };
    const gone = () => {
      if (seen > 0) lost?.(seen);
      done(true);
    };
    // A pipe whose reader went away says `error` (EPIPE) and then `close`, its buffer already emptied and the stream not
    // marked destroyed (process.stderr's): what it held then was never written. A close of a stream that emptied first
    // is the end of a wait that was over.
    const errored = () => stream.destroyed || Boolean((stream as { errored?: unknown }).errored);
    const listeners = [
      ["drain", () => again()],
      ["error", gone],
      ["close", () => (stream.writableLength === 0 && !errored() ? done(true) : gone())],
    ] as const;
    const again = () => {
      if (stream.writableLength === 0 && !stream.destroyed) return done(true);
      if (stream.destroyed) return gone();
      seen = stream.writableLength;
      const left = deadline - Date.now();
      if (left <= 0) return done(false);
      look = setTimeout(again, Math.min(STREAM_LOOK_MS, left));
    };
    for (const [event, listener] of listeners) stream.once(event, listener);
    again();
  });
}

/** The part of a close's bound (flushLines) a pipe's or a terminal's lines may take to be written: the rest is the
 *  note's, a log record of what was let go, so it is sent within the same bound. */
const STREAM_SHARE = 0.75;

/** The most bytes the note of what a close let go takes when it is written to a stream (noteWithoutLogs): a pipe takes
 *  a write of at most this many bytes whole or not at all (PIPE_BUF). */
const NOTE_BYTES = 4096;

/** Whether this process's log lines go out as records: off when no endpoint is set, or once their module failed to load. */
const recordsOn = (): boolean => (shipping === undefined ? logsOn(otelEnv(process.env)) : shipping !== null);

/** Whether a write to `fd` returns at once whatever its reader does: a pipe's or a socket's, which libuv opened
 *  non-blocking for Node's stream (a full one answers EAGAIN). A terminal's is not: a write to a paused terminal waits for
 *  it, and with it the process's one thread and the close's bound. */
const writesWithoutWaiting = (fd: number): boolean => {
  try {
    const stat = fs.fstatSync(fd);
    return stat.isFIFO() || stat.isSocket();
  } catch {
    return false;
  }
};

/** What a file's write of the note is waited for at least, past the close's bound if need be: the exit does not wait for a
 *  write in flight, and the note can reach it with the bound spent (a record not sent within it, an event loop held by
 *  the logs module's first load or an export of many records). */
const FILE_NOTE_MS = 100;

/** With records off, the note of what a close let go has no record to go in: it is written once to the one of stdout and
 *  stderr that let nothing go (its stream holds nothing, or it is a file) and that its caller did not keep it off
 *  (`letGo` holds both). A file's is made only while its writer holds nothing: it is then the writer's one write, off
 *  the event loop, waited for until `deadline` (FILE_NOTE_MS at least), since the exit does not wait for a write in
 *  flight. Behind a write that has not returned (a disk that stalls), the exit would write it at once on the process's
 *  one thread (drainSync), so it is said nowhere. A pipe's or a socket's is one write of the fd, at most NOTE_BYTES: a
 *  write the fd does not take at once (EAGAIN, a reader gone) is given up, never waited for or tried again, so the
 *  close's bound stays. A terminal's is not made, since a write to one can wait (writesWithoutWaiting). With both
 *  streams letting bytes go, or the other a terminal, there is nowhere to write it, and it is said nowhere. */
async function noteWithoutLogs(note: string, letGo: ReadonlySet<number>, deadline: number): Promise<void> {
  const line = Buffer.from(`${note}\n`);
  if (line.length > NOTE_BYTES) return;
  const to = noteTarget(letGo);
  if (!to) return;
  if (to.writer) {
    to.writer.line(note);
    await to.writer.flush(Math.max(FILE_NOTE_MS, deadline - Date.now()));
    return;
  }
  try {
    fs.writeSync(to.fd, line);
  } catch {
    // EAGAIN or a reader gone: the note is let go too.
  }
}

/** Where noteWithoutLogs writes the note: the first of stdout and stderr not in `letGo`, with its LineWriter when it is
 *  a file (one that holds nothing), or undefined when it can take no note (a terminal, a file still writing, a stream
 *  that holds bytes). */
function noteTarget(letGo: ReadonlySet<number>): { fd: number; writer: LineWriter | null } | undefined {
  for (const fd of [1, 2]) {
    if (letGo.has(fd)) continue;
    const writer = writerFor(fd);
    if (writer) return writer.queued > 0 ? undefined : { fd, writer };
    // A stream that holds bytes now (written since its wait) has a line part-written, maybe: a write of the fd's own
    // would go in ahead of the rest, so it gets none.
    if ((fd === 1 ? process.stdout : process.stderr).writableLength > 0) return undefined;
    return writesWithoutWaiting(fd) ? { fd, writer: null } : undefined;
  }
  return undefined;
}


/** Resolves once every line queued for stdout and stderr is written and every log record shipped is sent
 *  (flushLogRecords), or `boundMs` from now (false) if some still wait. A stdout or stderr that is a pipe or a terminal
 *  holds its lines in Node's stream, whoever wrote them (errLine, a run's output read through output-lines.ts): those
 *  are waited for too (streamWritten), within STREAM_SHARE of the bound, so a process.exit after this does not drop
 *  them. Those its reader has not taken by then are let go with the process, and those still held when its reader went
 *  away are lost; both are said in a log record at warn (the let-go "up to": the count is the stream's at the end of its
 *  share, and the reader may take more of it before the exit; the lost "about": streamWritten's last look) (shipLine, never to
 *  a stream that let bytes go: it has no room), sent within the rest of the bound. With records off it is written to
 *  the other stream instead (noteWithoutLogs), never one in `keepOff` (a stdout that carries a report). */
export async function flushLines(boundMs: number, { keepOff = [] }: { keepOff?: readonly number[] } = {}): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  const streams = ([[1, "stdout", process.stdout], [2, "stderr", process.stderr]] as const).filter(([fd]) => writerFor(fd) === null);
  const records = flushLogRecords(boundMs);
  // A file's queue has the whole bound, beside the streams' waits: the note waits for the streams alone, so a file
  // whose write never returns does not take the note's part of the bound.
  const filesWritten = Promise.all([...writers.values()].map((writer) => writer?.flush(boundMs) ?? true));
  const lost = new Map<number, number>();
  const streamsWritten = await Promise.all(
    streams.map(([fd, , stream]) =>
      streamWritten(stream, boundMs * STREAM_SHARE, (bytes) => {
        lost.set(fd, bytes);
        // Its reader is gone, so every later write to it fails (EPIPE): a line written in the rest of the close (the
        // first record's "[otel] logs are on" notice, say) must not end the process with an error no one handles.
        stream.on("error", () => {});
      }),
    ),
  );
  const held = streams.filter(([fd, , stream]) => stream.writableLength > 0 && !stream.destroyed && !lost.has(fd));
  if (held.length === 0 && lost.size === 0) return [...(await filesWritten), ...streamsWritten, await records].every(Boolean);
  const parts: string[] = [];
  if (held.length > 0) {
    const bytes = held.map(([, name, stream]) => `${stream.writableLength} bytes of ${name}`).join(" and ");
    parts.push(`up to ${bytes} unwritten at the close are let go: its reader had not taken them within ${Math.round(boundMs * STREAM_SHARE)} ms, and what it takes before the exit is still written`);
  }
  if (lost.size > 0) {
    const bytes = streams.filter(([fd]) => lost.has(fd)).map(([fd, name]) => `${lost.get(fd)} bytes of ${name}`).join(" and ");
    parts.push(`about ${bytes} unwritten at the close are lost: its reader went away before it took them`);
  }
  const note = `agentrun-serve runner: ${parts.join("; ")}`;
  const letGo = new Set([...held.map(([fd]) => fd), ...lost.keys(), ...keepOff]);
  if (!recordsOn()) {
    await noteWithoutLogs(note, letGo, deadline);
    return [...(await filesWritten), ...streamsWritten, await records].every(Boolean);
  }
  // Watched before it is shipped: once its record is shipped, only an export a collector took says it was said.
  const watch = watchLine(note);
  shipLine(note, "warn");
  const sent = await flushLogRecords(Math.max(0, deadline - Date.now()));
  // A note whose record no collector took within the bound goes where it would with logs off, since the process exits
  // next: its module did not load in time, or ended with no shipper (it did not load, or every endpoint was refused,
  // which flushLogRecords answers as nothing left to send); a queue dropped it (the one that waits for the module to
  // load, or the exporter's), or its export failed (flushLogRecords answers both as sent); or it was not sent in time.
  // A file's write is waited for FILE_NOTE_MS at least, though the record took the rest of the bound.
  const taken = watch.taken();
  watch.stop();
  if (!sent || !taken) await noteWithoutLogs(note, letGo, deadline);
  return [...(await filesWritten), ...streamsWritten, await records, sent].every(Boolean);
}
