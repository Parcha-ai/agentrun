// The count of a run's files for its census (run-census.ts censusOf) off the runner's event loop, in a WorkerPool
// (worker-pool.ts): one worker thread (census-cut-worker.ts), kept for the next file, that counts one whole file at a
// time. Fail closed: a file whose count misses its deadline, or whose worker fails, stops or answers anything but a
// whole answer, is not checked (CensusCutUnserved), never one with nothing to cut.
import type { CensusCutJob, CensusCutReply, FileCut } from "./census-cut-worker.js";
import { serveFile } from "./serve-file.js";
import { WorkerPool } from "./worker-pool.js";

/** How long a file waits for its count, its wait behind other files' included, before it is refused: longer than a
 *  run's end waits for its whole census (runner.ts CENSUS_MS), so only a count that is stuck meets it. */
export const CENSUS_CUT_MS = 120_000;

/** A file's count not made. Its message names why, never the file or its text. */
export class CensusCutUnserved extends Error {
  override readonly name = "CensusCutUnserved";
}

/** Where the cut of `values` falls in a file of `bytes`; undefined for bytes that are no text. Rejects when not checked. */
export type CensusCut = (bytes: Uint8Array, values: readonly string[]) => Promise<FileCut | undefined>;

const isRange = (range: unknown): boolean => Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger);

/** A cut by the worker file at `url`, each file's within `timeMs`. */
export function censusCutBy(url: URL, timeMs = CENSUS_CUT_MS): CensusCut {
  const pool = new WorkerPool<Omit<CensusCutJob, "id">, FileCut | undefined>(url, {
    noun: "count of a file",
    unserved: (why) => new CensusCutUnserved(why),
    answer: (reply) => {
      const got = reply as Partial<{ cut: unknown; text: unknown; failed: unknown }> & Pick<CensusCutReply, "id">;
      if (got.cut === "whole" || (Array.isArray(got.cut) && got.cut.every(isRange))) return { value: got.cut as FileCut };
      if (got.text === false) return { value: undefined };
      return { failed: typeof got.failed === "string" ? got.failed : "no whole answer" };
    },
  });
  // A view of a larger buffer would be sent with all of it: only the file's own bytes are.
  return (bytes, values) => pool.run({ bytes: bytes.byteLength === bytes.buffer.byteLength ? bytes : new Uint8Array(bytes), values }, timeMs);
}

/** The process's one census worker. */
export const censusCutInWorker: CensusCut = censusCutBy(serveFile("dist/census-cut-worker.js"));
