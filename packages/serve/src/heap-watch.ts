// The server's heap watch: a `server_heap_high` line, while the heap climbs toward its limit, naming the work under way
// (loop-doing.ts). The gauge (server-gauge.ts) reads the heap once a minute, so a heap that went from 500 MiB to its 1.9
// GiB limit in under a minute and ended the process left only a gauge line from before it began: nothing said which
// request took the memory. The watch reads the heap every second and says a line when the heap is past a share of its
// limit, or grew by a step within a short window, then again only at each further step, so the last lines before an
// out-of-memory end name the work that overlapped it. Only node's own modules load here.
import { performance } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import { type LoopDoing, loopDoing } from "./loop-doing.js";
import { logLine } from "./print.js";

/** How often the heap is read (ms). */
export const HEAP_WATCH_EVERY_MS = 1_000;
/** The share of the heap's limit past which the heap reads high. */
export const HEAP_HIGH_SHARE = 0.6;
/** The growth that is a step: within HEAP_GROWTH_WINDOW_MS it says a line, and a line is said again only a step past the last. */
export const HEAP_STEP_BYTES = 256 * 1024 * 1024;
/** The window growth is measured over, and the work a line names overlapped (ms). */
export const HEAP_GROWTH_WINDOW_MS = 10_000;
const MIB = 1024 * 1024;

/** One reading of the heap: when (ms, monotonic), the bytes in use, and the heap's limit. */
export interface HeapSample {
  readonly at: number;
  readonly used: number;
  readonly limit: number;
}

/** What a reading says: the heap is past its high share, or grew by a step in the window (`grew`, bytes, over it). */
export interface HeapSaid {
  readonly why: "high" | "growing";
  readonly grew: number;
}

/** The watch's rule over its readings. A line is said when the heap reads high or growing, and then again only once it is a
 *  step past the heap at the last line; once the heap falls a step below that, the next high or growing reading says one. */
export class HeapWatch {
  readonly #window: HeapSample[] = [];
  #said: number | undefined;

  constructor(private readonly options: { readonly highShare: number; readonly stepBytes: number; readonly windowMs: number } = { highShare: HEAP_HIGH_SHARE, stepBytes: HEAP_STEP_BYTES, windowMs: HEAP_GROWTH_WINDOW_MS }) {}

  /** Takes a reading; what it says, or undefined for no line. */
  read(sample: HeapSample): HeapSaid | undefined {
    const { highShare, stepBytes, windowMs } = this.options;
    this.#window.push(sample);
    while (this.#window[0]!.at < sample.at - windowMs) this.#window.shift();
    const grew = sample.used - Math.min(...this.#window.map((one) => one.used));
    if (this.#said !== undefined && sample.used <= this.#said - stepBytes) this.#said = undefined;
    const high = sample.used >= sample.limit * highShare;
    if (!high && grew < stepBytes) return undefined;
    if (this.#said !== undefined && sample.used < this.#said + stepBytes) return undefined;
    this.#said = sample.used;
    return { why: high ? "high" : "growing", grew };
  }
}

/** The line a reading says, naming the work that overlapped the window. */
export const heapLine = (sample: HeapSample, said: HeapSaid, doing: readonly { label: string; ms: number }[]): string =>
  logLine("server_heap_high", {
    why: said.why,
    heap_used_mib: Math.round(sample.used / MIB),
    heap_limit_mib: Math.round(sample.limit / MIB),
    grew_mib: Math.round(said.grew / MIB),
    window_s: Math.round(HEAP_GROWTH_WINDOW_MS / 1000),
    doing: doing.map((work) => `${work.label} ${work.ms}ms`).join(", ") || "none",
    level: "warn",
  });

/** Reads the heap every `everyMs` (its timer never holds the process up) and says each line through `write` until stop(). */
export function startHeapWatch({ write, doing = loopDoing, everyMs = HEAP_WATCH_EVERY_MS, now = () => performance.now(), heap = () => getHeapStatistics() }: { write: (line: string) => void; doing?: LoopDoing; everyMs?: number; now?: () => number; heap?: () => { used_heap_size: number; heap_size_limit: number } }): { stop(): void } {
  const watch = new HeapWatch();
  const timer = setInterval(() => {
    try {
      const stats = heap();
      const sample = { at: now(), used: stats.used_heap_size, limit: stats.heap_size_limit };
      const said = watch.read(sample);
      if (said) write(heapLine(sample, said, doing.during(HEAP_GROWTH_WINDOW_MS)));
    } catch {
      // A heap it could not read or a line it could not write never stops the server.
    }
  }, everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
