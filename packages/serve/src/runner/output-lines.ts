// A run's process writes to its stdout and stderr (a tool it started, a library's warning, its own last words): the
// runner reads both as lines (run-child-host.ts childLoop) and writes each on its own log as the run's, as it writes a log
// line the process posts. A line is read up to OUTPUT_HEAD_CHARS characters, wider than the head a runner's log shows
// (redact.ts headCut) and the reach of its cut, so a cut finds a held value in it as it would in the whole line; the rest
// of a longer line is counted, never kept. While the runner's log can take no more (`room`: line-out.ts errRoom, a pipe
// whose reader is slow), the reading pauses: the process's own writes then wait on its pipe, never in the runner.
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/** How much of one line of a process's output is kept: four times the shown head (SHOWN_HEAD_CHARS), past a cut's reach. */
export const OUTPUT_HEAD_CHARS = 65_536;

/** Each line `stream` writes (a break: \n; a last line with none, at its end) to `each`, as its head (OUTPUT_HEAD_CHARS at
 *  most) and the line's size in UTF-8 bytes. After each chunk, `room` (undefined: there is room) says whether `each`'s
 *  writer can take more: while its promise is pending, the stream is paused. Resolves once the stream ends, closes or
 *  fails; never throws. No stream (a process that never started): resolves now. */
export function eachOutputLine(stream: Readable | null | undefined, each: (head: string, bytes: number) => void, room: () => Promise<void> | undefined = () => undefined): Promise<void> {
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
  return new Promise((resolve) => {
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      const rest = decoder.end();
      if (rest) take(rest);
      if (open) line();
      resolve();
    };
    stream.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      let from = 0;
      for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", from)) {
        take(text.slice(from, at));
        line();
        from = at + 1;
      }
      if (from < text.length) take(text.slice(from));
      const waits = room();
      if (waits) {
        stream.pause();
        void waits.then(() => stream.resume());
      }
    });
    stream.once("end", end);
    stream.once("close", end);
    stream.once("error", end);
  });
}
