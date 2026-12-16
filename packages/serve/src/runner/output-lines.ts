// A run's process writes to its stdout and stderr (a tool it started, a library's warning, its own last words): the
// runner reads both as lines (run-child-host.ts childLoop) and writes each on its own log as the run's, as it writes a log
// line the process posts. A line is read up to OUTPUT_HEAD_CHARS characters, wider than the head a runner's log shows
// (redact.ts headCut) and the reach of its cut, so a cut finds a held value in it as it would in the whole line; the rest
// of a longer line is counted, never kept.
//
// Writing a line costs the runner's one thread a cut (tens of microseconds with a run's values held), and one chunk of
// output can hold tens of thousands of lines. So lines are written in turns: every reader of every run shares one turn
// of OUTPUT_TURN_MS on the thread, then the thread runs its other work (each claim's renew, every other run's channel)
// before the next turn, and the readers take turns in rotation. While the runner's log can take no more (`room`:
// line-out.ts errRoom, a pipe whose reader is slow or a file's queue half full), the reading stops: the process's own
// writes then wait on its pipe, never in the runner.
//
// A run's end (`ended`: its process's tree reaped) does not stop the reading: what the run wrote before then is written,
// however long the log takes to have room, as it was when the run's output went to the runner's stream itself. Its
// stream ends once no process holds it. One that does not (a process that left the run's tree holds it) is let go: once
// it has given nothing for END_QUIET_MS while the reader had room, or once END_READ_BYTES more were read from it after
// the end. The bytes it still held then are told to `ended.letGo`, and the line it was in the middle of is dropped, never
// written as a whole one: its end may be unread, and a cut finds a held value whole, never a head of one.
import { performance } from "node:perf_hooks";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/** How much of one line of a process's output is kept: four times the shown head (SHOWN_HEAD_CHARS), past a cut's reach. */
export const OUTPUT_HEAD_CHARS = 65_536;
/** How long one turn of writing output lines holds the runner's thread, every run's readers together. */
export const OUTPUT_TURN_MS = 2;
/** How long a stream still open after its run's end may give nothing, while its reader has room, before it is let go. */
export const END_QUIET_MS = 2_000;
/** How much a stream may give after its run's end before it is let go: more than its pipe and its reader hold. */
export const END_READ_BYTES = 1024 * 1024;

/** A reader's work in one turn, until `turnEnds` (performance.now()): true when it has more to do now. */
type Work = (turnEnds: number) => boolean;

/** The readers with work, in the order of their next turn. */
const ready = new Set<Work>();
let turnSet = false;

const schedule = (work: Work): void => {
  ready.add(work);
  if (!turnSet) {
    turnSet = true;
    setImmediate(turn);
  }
};

/** One turn: each reader in rotation until OUTPUT_TURN_MS is spent, one with more to do going to the back. The next turn
 *  is set from this one, so it runs on the thread's next pass, after that pass's timers and I/O. */
function turn(): void {
  turnSet = false;
  const ends = performance.now() + OUTPUT_TURN_MS;
  for (const work of [...ready]) {
    if (performance.now() >= ends) break;
    ready.delete(work);
    if (work(ends)) ready.add(work);
  }
  if (ready.size > 0 && !turnSet) {
    turnSet = true;
    setImmediate(turn);
  }
}

/** Every reader's promise (eachOutputLine's) until it settles. */
const reading = new Set<Promise<void>>();

/** Resolves true once every reader started so far has written all it read and settled, or false `boundMs` from now if
 *  some still read or wait for room: a runner's close (runner/main.ts, runner/beside.ts) waits for it before it flushes
 *  its lines and exits, so a run's last output, still being read, is not lost with the process. */
export async function outputsWritten(boundMs: number): Promise<boolean> {
  if (reading.size === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), boundMs)));
  try {
    return await Promise.race([Promise.all([...reading]).then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A run's end, as a reader of the run's output is told it. */
export interface OutputEnd {
  readonly signal: AbortSignal;
  /** The stream was let go after the run's end, `unread` bytes of it in hand (the line it was in the middle of among
   *  them) and anything its process wrote after them unread. */
  letGo(unread: number): void;
}

/** Each line `stream` writes (a break: \n; a last line with none, at its end) to `each`, as its head (OUTPUT_HEAD_CHARS at
 *  most) and the line's size in UTF-8 bytes, in turns (see the top of this file). Before each line, `room` (undefined:
 *  there is room) says whether `each`'s writer can take it: while its promise is pending, the line waits and the stream
 *  is not read. Asked before every write, after a wait too, so readers that wait on one room each ask again in turn and
 *  together write at most one line past it.
 *  `ended`: the run's end, after which a stream that stays open is let go. Resolves once the stream has ended, closed or
 *  failed and every line read from it is written, or once it is let go; never throws. No stream (a process that never
 *  started): resolves now. */
export function eachOutputLine(stream: Readable | null | undefined, each: (head: string, bytes: number) => void, room: () => Promise<void> | undefined = () => undefined, ended?: OutputEnd): Promise<void> {
  if (!stream) return Promise.resolve();
  const decoder = new StringDecoder("utf8");
  let head = "";
  let bytes = 0;
  let open = false;
  const take = (text: string) => {
    if (head.length < OUTPUT_HEAD_CHARS) head += text.slice(0, OUTPUT_HEAD_CHARS - head.length);
    bytes += Buffer.byteLength(text, "utf8");
    open = true;
  };
  // An empty line is none; a line that ends in \r\n ends at its \r.
  const line = () => {
    const crlf = head.endsWith("\r") && head.length < OUTPUT_HEAD_CHARS;
    const [shown, size] = crlf ? [head.slice(0, -1), bytes - 1] : [head, bytes];
    head = "";
    bytes = 0;
    open = false;
    if (size > 0) each(shown, size);
  };
  const reader = new Promise<void>((resolve) => {
    /** A chunk read and decoded, written up to `from`. */
    let text = "";
    let from = 0;
    /** The stream ended, closed or failed: once what it holds is read and written, so is its last line. */
    let finished = false;
    let done = false;
    let waiting = false;
    /** Bytes read since the run's end (undefined: it has not ended), and the timer that lets a quiet stream go. */
    let afterEnd: number | undefined;
    let quiet: NodeJS.Timeout | undefined;
    const settle = () => {
      done = true;
      clearTimeout(quiet);
      ended?.signal.removeEventListener("abort", runEnded);
      ready.delete(work);
      resolve();
    };
    const letGo = () => {
      if (done) return;
      const unread = stream.readableLength + Buffer.byteLength(text.slice(from), "utf8") + (open ? bytes : 0);
      stream.destroy();
      settle();
      ended?.letGo(unread);
    };
    // Once the run has ended, a stream with nothing to read while its reader has room has END_QUIET_MS to end.
    const quietFrom = () => {
      clearTimeout(quiet);
      quiet = afterEnd === undefined || done || waiting || finished ? undefined : setTimeout(letGo, END_QUIET_MS);
    };
    /** True when `each`'s writer has no room now: the reader waits for it, then takes its turn again. */
    const roomless = () => {
      const waits = room();
      if (!waits) return false;
      waiting = true;
      void waits.then(() => {
        waiting = false;
        schedule(work);
      });
      return true;
    };
    const work: Work = (turnEnds) => {
      while (!done && !waiting) {
        if (from >= text.length) {
          const chunk = stream.read() as Buffer | string | null;
          if (chunk === null) {
            if (!finished) {
              quietFrom();
              return false;
            }
            const rest = decoder.end();
            if (rest) take(rest);
            if (open) {
              // Its last line waits for room as every other does; read again, the stream and the decoder have no more.
              if (roomless()) return false;
              line();
            }
            settle();
            return false;
          }
          clearTimeout(quiet);
          text = typeof chunk === "string" ? chunk : decoder.write(chunk);
          from = 0;
          // Past what the run's pipe could have held at its end: a process outside its tree is writing. Let go, this
          // chunk in hand.
          if (afterEnd !== undefined && (afterEnd += chunk.length) > END_READ_BYTES) {
            letGo();
            return false;
          }
          continue;
        }
        const at = text.indexOf("\n", from);
        if (at === -1) {
          take(text.slice(from));
          from = text.length;
        } else {
          if (roomless()) return false;
          take(text.slice(from, at));
          from = at + 1;
          line();
        }
        if (performance.now() >= turnEnds) return true;
      }
      return false;
    };
    function runEnded() {
      afterEnd ??= 0;
      if (!ready.has(work)) quietFrom();
    }
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(quiet);
      schedule(work);
    };
    // Read as it is readable, never as it flows: a paused stream is resumed by its process's exit (child_process
    // flushStdio resumes each stdio stream with no `readable` listener), and a reader that waits for room must not be.
    stream.on("readable", () => {
      if (!done) schedule(work);
    });
    stream.once("end", finish);
    stream.once("close", finish);
    stream.on("error", finish);
    if (ended?.signal.aborted) runEnded();
    else ended?.signal.addEventListener("abort", runEnded, { once: true });
  });
  reading.add(reader);
  void reader.then(() => reading.delete(reader));
  return reader;
}
