// A worker thread that runs workflow code nodes, one at a time, each in a fresh QuickJS engine compiled to WebAssembly
// (code-wasm.ts holds the pool and its limits).
//
// In a local worker thread or a one-job jailed process, the engine is handed nothing of the host. No host function is registered in it, no module loader is
// set (an `import()` finds nothing), and its only system calls are the WASI shim's: its writes go nowhere, its clock
// is fixed, and its randomness (Math.random among it) is drawn from the node's seed, so a replay computes the same.
// One string goes in, the JSON of the node's state and context, and one string comes out, the JSON of its outcome (dsl
// transformScript). Its heap, its stack and its time are capped; a node that runs past its time is interrupted at its
// next instruction, and the pool ends this thread if even that never comes.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { performance } from "node:perf_hooks";
import { parentPort } from "node:worker_threads";
import { QuickJS } from "quickjs-wasi";

/** One node for the engine: its script (dsl transformScript), its input (the JSON of { state, ctx }), the seed of its
 *  clock and randomness, and its limits. */
export interface CodeJob {
  readonly id: number;
  readonly script: string;
  readonly input: string;
  readonly seed: number;
  readonly timeoutMs: number;
  readonly memoryBytes: number;
  readonly stackBytes: number;
  /** The most bytes the node's outcome may hold: one over it is refused here, before it is posted to the runner. */
  readonly maxBytes: number;
}

/** What the engine made of one node: the outcome's JSON text, or why it stopped short of one. `vmMs` is the engine's
 *  start, `runMs` the node's run in it. */
export type CodeJobAnswer =
  | { readonly id: number; readonly ok: true; readonly out: string; readonly vmMs: number; readonly runMs: number }
  | { readonly id: number; readonly ok: false; readonly stop: "time" | "memory" | "engine"; readonly words: string; readonly vmMs: number; readonly runMs: number }
  | { readonly id: number; readonly ok: false; readonly stop: "size"; readonly outBytes: number; readonly vmMs: number; readonly runMs: number };

/** The engine's WebAssembly module, compiled once for this thread. */
let compiled: Promise<WebAssembly.Module> | undefined;
const engineModule = (): Promise<WebAssembly.Module> =>
  (compiled ??= readFile(createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm")).then((bytes) => WebAssembly.compile(bytes)));

/** The clock the engine reads: one fixed instant (2000-01-01T00:00:00Z), whatever the time. */
const FIXED_CLOCK_NS = 946_684_800_000n * 1_000_000n;

/** The engine's system calls over its memory: writes taken and dropped, the clock fixed, randomness from `seed`. */
function wasiOf(seed: number) {
  let state = seed >>> 0 || 0x9e3779b9;
  const next = (): number => {
    // xorshift32: deterministic, and never zero from a nonzero start.
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  return (memory: WebAssembly.Memory) => ({
    fd_write(_fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      const view = new DataView(memory.buffer);
      let total = 0;
      for (let i = 0; i < iovsLen; i++) total += view.getUint32(iovsPtr + i * 8 + 4, true);
      view.setUint32(nwrittenPtr, total, true);
      return 0;
    },
    clock_time_get(_clock: number, _precision: bigint, resultPtr: number): number {
      new DataView(memory.buffer).setBigUint64(resultPtr, FIXED_CLOCK_NS, true);
      return 0;
    },
    random_get(bufPtr: number, bufLen: number): number {
      const bytes = new Uint8Array(memory.buffer, bufPtr, bufLen);
      for (let i = 0; i < bufLen; i++) bytes[i] = next() & 0xff;
      return 0;
    },
  });
}

/** The engine's Math.random replaced by mulberry32 from `seed`: the language alone, before the node's code runs. */
const reseed = (seed: number): string =>
  `(function (a) { Object.defineProperty(Math, "random", { value: function random() { a = (a + 0x6d2b79f5) | 0; var t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }, writable: true, configurable: true }); })(${seed >>> 0});`;

const wordsOf = (error: unknown): string => String((error as { message?: unknown } | null)?.message ?? error).slice(0, 2000);

/** One node in a fresh engine, disposed after. */
export async function runJob(job: CodeJob): Promise<CodeJobAnswer> {
  const started = performance.now();
  let deadline = Number.POSITIVE_INFINITY;
  let vm: QuickJS;
  try {
    vm = await QuickJS.create({
      wasm: await engineModule(),
      memoryLimit: job.memoryBytes,
      maxStackSize: job.stackBytes,
      interruptHandler: () => performance.now() > deadline,
      wasi: wasiOf(job.seed),
    });
  } catch (error) {
    return { id: job.id, ok: false, stop: "engine", words: `the engine did not start: ${wordsOf(error)}`, vmMs: performance.now() - started, runMs: 0 };
  }
  const made = performance.now();
  deadline = made + job.timeoutMs;
  const vmMs = made - started;
  try {
    // The engine seeds Math.random from its clock, which is fixed: reseeded here from the node's own seed, so each node
    // draws its own numbers, and the same ones on a replay.
    vm.evalCode(reseed(job.seed), "seed.js").dispose();
    const fn = vm.evalCode(job.script, "code-node.js");
    const input = vm.newString(job.input);
    const out = vm.callFunction(fn, vm.getUndefined(), input);
    // The script answers one string. Anything else is not read: no object of the engine's is ever turned into the host's.
    const text = vm.typeof(out) === "string" ? vm.dump(out) : undefined;
    for (const handle of [out, input, fn]) handle.dispose();
    if (typeof text !== "string") return { id: job.id, ok: false, stop: "engine", words: "the code node's script answered no outcome", vmMs, runMs: performance.now() - made };
    const outBytes = Buffer.byteLength(text, "utf8");
    if (outBytes > job.maxBytes) return { id: job.id, ok: false, stop: "size", outBytes, vmMs, runMs: performance.now() - made };
    return { id: job.id, ok: true, out: text, vmMs, runMs: performance.now() - made };
  } catch (error) {
    const words = wordsOf(error);
    const runMs = performance.now() - made;
    if (performance.now() > deadline || /\binterrupted\b/.test(words)) return { id: job.id, ok: false, stop: "time", words, vmMs, runMs };
    if (/out of memory/i.test(words)) return { id: job.id, ok: false, stop: "memory", words, vmMs, runMs };
    return { id: job.id, ok: false, stop: "engine", words, vmMs, runMs };
  } finally {
    try {
      vm.dispose();
    } catch {
      // An engine that ran out of memory may not free cleanly; the thread's next node gets a fresh one either way.
    }
  }
}

parentPort?.on("message", (job: CodeJob) => {
  void runJob(job).then((answer) => parentPort!.postMessage(answer));
});

// Only the jail starts this entry as a process. Accept one job and let the parent
// dispose of the entire process group after reading the bounded answer.
if (!parentPort && process.argv[2] === "workflow") {
  // As the script host does (script-host.ts): a stop signal sent to every process leaves the workflow it holds running.
  for (const name of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(name, () => {});
  const lines = createInterface({ input: process.stdin });
  lines.once("line", async line => {
    const answer = await runJob(JSON.parse(line) as CodeJob);
    process.stdout.write(JSON.stringify(answer) + "\n");
  });
  process.stdout.write('{"t":"ready"}\n');
}
