// A run file's cut (redactSecrets) off the server's event loop, in a WorkerPool (worker-pool.ts): one worker thread
// (cut-worker.ts), kept for the next read, that cuts one text at a time. A read waits for its cut at most its deadline, counted from its call, its wait behind
// another read's cut included. Past it the read's cut is refused (CutUnserved), never answered with the text uncut: a cut
// still queued is dropped, and a cut running is stopped by terminating its worker, which the next cut makes anew. A
// worker that fails or stops refuses the cut it held. Kept, the worker costs a cut about a tenth of what a worker made for
// each read costs, a few ms over the cut made inline (50 files of 20 KiB, 20 values: about 8, 80 and 5 ms a read). It
// never holds a process open: it is unref'd, and a cut waiting on it is held by its own timer.
import type { CutJob, CutReply } from "./cut-worker.js";
import { WorkerPool } from "./worker-pool.js";
import { serveFile } from "./serve-file.js";

/** How long a run file read waits for its cut before refusing it (503): under a template eval grader's 10 s per read. */
export const CUT_MS = 5_000;

/** A cut not made: past its deadline, or its worker failed or stopped. Its message names why, never the text. */
export class CutUnserved extends Error {
  override readonly name = "CutUnserved";
}

export class CutPool {
  readonly #pool: WorkerPool<Omit<CutJob, "id">, string>;

  constructor(url: URL) {
    this.#pool = new WorkerPool<Omit<CutJob, "id">, string>(url, {
      noun: "cut",
      unserved: (why) => new CutUnserved(why),
      answer: (reply) => {
        const cut = reply as CutReply;
        return "text" in cut ? { value: cut.text } : { failed: cut.failed };
      },
    });
  }

  /** `text` cut as redactSecrets(text, values, max, held) cuts it, in the worker, or CutUnserved past `timeMs`. */
  cut(text: string, values: readonly string[], max: number, held: readonly (readonly [number, number])[], timeMs: number): Promise<string> {
    return this.#pool.run({ text, values, max, held }, timeMs);
  }
}

const pool = new CutPool(serveFile("dist/cut-worker.js"));

/** `text` cut as redactSecrets cuts it, in the server's one cut worker, or CutUnserved past `timeMs`. */
export function cutInWorker(text: string, values: readonly string[], max: number, held: readonly (readonly [number, number])[] = [], timeMs = CUT_MS): Promise<string> {
  return pool.cut(text, values, max, held, timeMs);
}
