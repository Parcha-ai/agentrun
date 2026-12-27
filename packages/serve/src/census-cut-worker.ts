// One file's count in a run's census (census-cut-pool.ts), in a worker thread: its bytes read as text and every handed
// value looked for in it, so a count over many files and many values holds this thread and never the runner's. A file
// comes whole, never in pieces, so a value is found wherever it lies in it. One job at a time, each answered by its id:
// where the cut falls, `text: false` for bytes that are no text, or the name of what it threw (never its message, which
// may quote the file).
import { parentPort } from "node:worker_threads";
import type { Span } from "./redact/match.js";
import { heldSpans } from "./redact/secrets.js";

/** What the cut does to a file: the byte ranges [start, end) cut in place, in order, or "whole". */
export type FileCut = [number, number][] | "whole";

export type CensusCutJob = { readonly id: number; readonly bytes: Uint8Array; readonly values: readonly string[] };
export type CensusCutReply = { readonly id: number; readonly cut: FileCut } | { readonly id: number; readonly text: false } | { readonly id: number; readonly failed: string };

/** `spans` of `text` (UTF-16 offsets, in order, apart) as byte ranges of its UTF-8 bytes. */
function byteRanges(text: string, spans: readonly Span[]): [number, number][] {
  const out: [number, number][] = [];
  let at = 0;
  let byte = 0;
  for (const [start, end] of spans) {
    byte += Buffer.byteLength(text.slice(at, start));
    const from = byte;
    byte += Buffer.byteLength(text.slice(start, end));
    out.push([from, byte]);
    at = end;
  }
  return out;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Where the cut of `values` falls in a file of `bytes`, or undefined for bytes a cut read refuses (not UTF-8, a NUL). */
export function cutOfFile(bytes: Uint8Array, values: readonly string[]): FileCut | undefined {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return undefined;
  }
  if (text.includes("\u0000")) return undefined;
  const spans = heldSpans(text, values);
  return spans === "whole" ? "whole" : byteRanges(text, spans);
}

/** The values of the job before: a job with the same ones is cut with that array, whose needles are derived once
 *  (redact/secrets.ts derivedOf keeps them by array, and each job brings a new one). */
let last: readonly string[] = [];

parentPort?.on("message", ({ id, bytes, values }: CensusCutJob) => {
  let reply: CensusCutReply;
  try {
    if (values.length !== last.length || !values.every((value, at) => value === last[at])) last = values;
    const cut = cutOfFile(bytes, last);
    reply = cut === undefined ? { id, text: false } : { id, cut };
  } catch (error) {
    reply = { id, failed: error instanceof Error ? error.name : "unknown" };
  }
  parentPort!.postMessage(reply);
});
