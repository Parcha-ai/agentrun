// A workflow's code nodes, each run in a fresh JavaScript engine compiled to WebAssembly (QuickJS), in a worker thread of
// the owner's local process or a separate jailed process for each shared job.
//
// The node's script (dsl transformScript:
// the same function compileTransform builds) is evaluated with no host function, no module loader, no file, no
// network, no environment and no timer: one string goes in (the JSON of its state and context) and one string comes out
// (the JSON of its outcome), parsed here. Its heap and stack are capped, its clock is fixed and its randomness seeded
// from the run and the node, so a replay computes the same. Past its time it is interrupted at its next instruction, and
// a second later its thread is ended, whatever it was doing. Each node's run is on the run's node log as a `code` effect,
// with what it cost: the engine's start (vm_ms), its run (run_ms) and the bytes in and out.
import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { type CodeNode, type TransformOutcome, transformScript, WorkflowCodeError } from "@parcha/agentrun-dsl";
import { CODE_NODE_FAILED_CODE } from "./code-nodes-off.js";
import type { CodeJob, CodeJobAnswer } from "./code-wasm-worker.js";
import { type Line, type ScriptJail, scriptChild, scriptJailOf } from "./script-jail.js";
import { serveFile } from "../serve-file.js";

/** How long one code node may run in its engine. */
export const CODE_NODE_TIMEOUT_MS = 30_000;
/** The most a code node's input (its state and context, as JSON) or its outcome may be. */
export const CODE_NODE_MAX_BYTES = 8 * 1024 * 1024;
/** The engine's heap: room for an 8 MiB state parsed, and the value made from it. */
export const CODE_NODE_MEMORY_BYTES = 256 * 1024 * 1024;
/** The engine's stack (its largest). */
export const CODE_NODE_STACK_BYTES = 512 * 1024;
/** The engine's name on a code node's receipt. */
export const CODE_NODE_ENGINE = "quickjs-wasm";
/** How long past its time a node that never reached an instruction the interrupt could stop (one long built-in call)
 *  keeps its thread before the thread is ended. */
const KILL_GRACE_MS = 1_000;
/** The most engine threads the process keeps. */
const MAX_THREADS = Math.max(1, Math.min(4, availableParallelism()));

/** The DSL's runCode for a code node: the transform's value, or its error thrown. */
export type RunCode = (node: CodeNode, state: unknown, ctx: { readonly sop?: string; readonly label: string; readonly executionPath: string; readonly item?: { readonly index: number }; readonly signal?: AbortSignal }) => Promise<unknown>;

/** A code node that did not run to an outcome (past its time or its memory, too large a state or result, an engine that
 *  failed), in words that name it. Its code's own failure (it threw) is the DSL's WorkflowCodeError. */
export class CodeNodeFailed extends Error {
  override name = "CodeNodeFailed";
  readonly code = CODE_NODE_FAILED_CODE;
}

/** What one code node's run cost, on its `code` effect's end in the node log. */
export type CodeReceipt = { readonly engine: typeof CODE_NODE_ENGINE; readonly vm_ms: number; readonly run_ms: number; readonly in_bytes: number; readonly out_bytes: number };

/** A code node's run as the node log's lines (pause.ts NodeLine): its start, then its end with its receipt. */
export type CodeLine =
  | { readonly t: "effect.start"; readonly path: string; readonly item: number | null; readonly tool: "code"; readonly label: string; readonly input: { readonly engine: typeof CODE_NODE_ENGINE; readonly in_bytes: number }; readonly at: string }
  | { readonly t: "effect.end"; readonly path: string; readonly item: number | null; readonly tool: "code"; readonly label: string; readonly status: "done" | "failed" | "stopped"; readonly output: CodeReceipt; readonly error?: string; readonly at: string };

export interface CodeRunnerOptions {
  readonly jail?: ScriptJail;
  /** What seeds each node's randomness, with its execution path and map item: the run's id. */
  readonly seed: string;
  /** Told each node's start and end (its receipt), for the node log. Each write is awaited: one that fails (the claim
   *  lost its right to write, the store failed) fails the node, and the run stops as for any failed write. */
  readonly log?: (line: CodeLine) => void | Promise<void>;
  /** Told each node that did not run to an outcome, before it throws: the run ends in its words (code_node_failed). */
  readonly failed?: (error: CodeNodeFailed) => void;
  readonly timeoutMs?: number;
  readonly memoryBytes?: number;
  readonly maxBytes?: number;
}

const round = (ms: number) => Math.round(ms * 100) / 100;
const timeOf = (ms: number) => (ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`);
const mib = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MiB`;

/** The seed of a node's randomness: the same for the same run, node and item, so a replay draws the same numbers. */
export const codeSeed = (seed: string, executionPath: string, item: number | null): number =>
  createHash("sha256").update(`${seed}\n${executionPath}\n${item ?? ""}`).digest().readUInt32LE(0);

/** The run's executor for its code nodes. */
export function codeRunner(options: CodeRunnerOptions): RunCode {
  const timeoutMs = options.timeoutMs ?? CODE_NODE_TIMEOUT_MS;
  const memoryBytes = options.memoryBytes ?? CODE_NODE_MEMORY_BYTES;
  const maxBytes = options.maxBytes ?? CODE_NODE_MAX_BYTES;
  return async (node, state, ctx) => {
    const label = ctx.label || node.label;
    const item = ctx.item ? ctx.item.index : null;
    const at = () => new Date().toISOString();
    const fail = (words: string): CodeNodeFailed => {
      const error = new CodeNodeFailed(words);
      options.failed?.(error);
      return error;
    };
    // The script first: a source the DSL refuses (empty) is the code's own failure, as compileTransform's would be.
    let script: string;
    try {
      script = transformScript(node.code);
    } catch (cause) {
      throw new WorkflowCodeError(label, cause);
    }
    const input = JSON.stringify({ state, ctx: { ...(ctx.sop === undefined ? {} : { sop: ctx.sop }) } });
    const inBytes = Buffer.byteLength(input, "utf8");
    if (inBytes > maxBytes) throw fail(`code node "${label}" did not run: its state is ${inBytes} bytes, over the ${maxBytes} a code node is given.`);
    await options.log?.({ t: "effect.start", path: ctx.executionPath, item, tool: "code", label, input: { engine: CODE_NODE_ENGINE, in_bytes: inBytes }, at: at() });
    const ended = async (status: "done" | "failed" | "stopped", answer: { vmMs: number; runMs: number } | undefined, outBytes: number, error?: string): Promise<void> =>
      await options.log?.({ t: "effect.end", path: ctx.executionPath, item, tool: "code", label, status, output: { engine: CODE_NODE_ENGINE, vm_ms: round(answer?.vmMs ?? 0), run_ms: round(answer?.runMs ?? 0), in_bytes: inBytes, out_bytes: outBytes }, ...(error ? { error } : {}), at: at() });
    let answer: CodeJobAnswer;
    try {
      answer = await engines.run({ script, input, seed: codeSeed(options.seed, ctx.executionPath, item), timeoutMs, memoryBytes, stackBytes: CODE_NODE_STACK_BYTES, maxBytes }, timeoutMs + KILL_GRACE_MS, options.jail ?? scriptJailOf(), ctx.signal);
    } catch (error) {
      if (ctx.signal?.aborted) {
        // Stopped: the abort is what the run sees, even if its receipt can no longer be written. Its end says stopped, never
        // failed: the run or a sibling's failure cut it (a code node's own time is the engine's, below), so its map item
        // reads stopped (graph-view.ts).
        await ended("stopped", undefined, 0, "stopped").catch(() => {});
        throw error;
      }
      const words = error instanceof EngineLost && error.late
        ? `code node "${label}" ran past ${timeOf(timeoutMs)} and was stopped.`
        : `code node "${label}" did not run to an outcome: ${(error as Error).message}.`;
      await ended("failed", undefined, 0, words);
      throw fail(words);
    }
    if (!answer.ok && answer.stop === "size") {
      // Measured in the engine's thread, so a result over the bytes is never copied to the runner.
      const words = `code node "${label}" returned ${answer.outBytes} bytes, over the ${maxBytes} a code node is given.`;
      await ended("failed", answer, answer.outBytes, words);
      throw fail(words);
    }
    if (!answer.ok) {
      const words = answer.stop === "time"
        ? `code node "${label}" ran past ${timeOf(timeoutMs)} and was stopped.`
        : answer.stop === "memory"
          ? `code node "${label}" ran out of memory: a code node is given ${mib(memoryBytes)}.`
          : `code node "${label}" did not run to an outcome: ${answer.words}`;
      await ended("failed", answer, 0, words);
      throw fail(words);
    }
    const outBytes = Buffer.byteLength(answer.out, "utf8");
    if (outBytes > maxBytes) {
      const words = `code node "${label}" returned ${outBytes} bytes, over the ${maxBytes} a code node is given.`;
      await ended("failed", answer, outBytes, words);
      throw fail(words);
    }
    const outcome = outcomeOf(answer.out);
    if (!outcome) {
      const words = `code node "${label}" gave no result the runner could read.`;
      await ended("failed", answer, outBytes, words);
      throw fail(words);
    }
    if (!outcome.ok) {
      // Out of memory the code caught and turned into its error is still the engine's limit, said as one.
      if (outcome.error === "out of memory") {
        const words = `code node "${label}" ran out of memory: a code node is given ${mib(memoryBytes)}.`;
        await ended("failed", answer, outBytes, words);
        throw fail(words);
      }
      await ended("failed", answer, outBytes, outcome.error);
      // The code's own failure, in the words and class the DSL gives it when it runs one in process.
      throw new WorkflowCodeError(label, new Error(outcome.error));
    }
    await ended("done", answer, outBytes);
    return outcome.undefined ? undefined : outcome.value;
  };
}

/** The script's answer read as a TransformOutcome; anything else is undefined. */
function outcomeOf(text: string): TransformOutcome | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const outcome = parsed as Partial<{ ok: unknown; error: unknown }> | null;
  if (outcome && typeof outcome === "object" && outcome.ok === true) return parsed as TransformOutcome;
  if (outcome && typeof outcome === "object" && outcome.ok === false && typeof outcome.error === "string") return parsed as TransformOutcome;
  return undefined;
}

/** An engine thread that did not answer its job: ended past the job's time (`late`), or failed or stopped. */
class EngineLost extends Error {
  constructor(message: string, readonly late = false) {
    super(message);
    this.name = "EngineLost";
  }
}

type Pending = {
  readonly job: CodeJob;
  readonly binary?: string;
  readonly killMs: number;
  readonly resolve: (answer: CodeJobAnswer) => void;
  readonly reject: (error: Error) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
};

type Thread = { readonly worker: Worker; running?: Pending; timer?: NodeJS.Timeout };

/**
 * The process's engine threads: up to MAX_THREADS, made as jobs need them and kept for the next. A thread runs one job at
 * a time, and a job's time counts from the moment a thread takes it, never its wait. A job past its time plus
 * KILL_GRACE_MS ends its thread (the next job makes a new one); an aborted job is dropped from the queue, or ends its
 * thread. A thread never holds the process open while idle.
 */
class Engines {
  readonly #threads: Thread[] = [];
  readonly #queue: Pending[] = [];
  #next = 1;
  #jailed = 0;

  run(job: Omit<CodeJob, "id">, killMs: number, jail: ScriptJail, signal?: AbortSignal): Promise<CodeJobAnswer> {
    return new Promise<CodeJobAnswer>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      if (jail.mode === "misset") return reject(new EngineLost("invalid script jail setting"));
      const pending: Pending = { ...(jail.mode === "required" ? { binary: jail.binary } : {}), job: { ...job, id: this.#next++ }, killMs, resolve, reject, ...(signal ? { signal } : {}) };
      if (signal) {
        pending.onAbort = () => this.#abort(pending);
        signal.addEventListener("abort", pending.onAbort, { once: true });
      }
      this.#queue.push(pending);
      this.#pump();
    });
  }

  #abort(pending: Pending): void {
    const reason = pending.signal?.reason instanceof Error ? pending.signal.reason : new Error("aborted");
    const queued = this.#queue.indexOf(pending);
    if (queued >= 0) {
      this.#queue.splice(queued, 1);
      pending.reject(reason);
      return;
    }
    const thread = this.#threads.find((one) => one.running === pending);
    if (thread) this.#end(thread, reason);
  }

  #pump(): void {
    while (this.#queue.length > 0) {
      const next = this.#queue[0]!;
      if (this.#jailed + this.#threads.filter(one => one.running).length >= MAX_THREADS) return;
      if (next.binary) {
        this.#queue.shift();
        this.#unlisten(next);
        this.#jailed++;
        void jailedJob(next, next.binary).then(next.resolve, next.reject).finally(() => {
          this.#jailed--;
          this.#pump();
        });
        continue;
      }
      let thread = this.#threads.find((one) => !one.running);
      if (!thread) {
        if (this.#threads.length >= MAX_THREADS) return;
        try {
          thread = this.#make();
        } catch (error) {
          // No thread could be made: the job is refused now, never left waiting, and never thrown out of the pump.
          const pending = this.#queue.shift()!;
          this.#unlisten(pending);
          pending.reject(new EngineLost(`no engine thread could start (${error instanceof Error ? error.name : "error"})`));
          continue;
        }
      }
      const pending = this.#queue.shift()!;
      thread.running = pending;
      thread.timer = setTimeout(() => this.#end(thread!, new EngineLost(`past its time`, true)), pending.killMs);
      thread.worker.ref();
      thread.worker.postMessage(pending.job);
    }
  }

  #unlisten(pending: Pending): void {
    if (pending.onAbort) pending.signal?.removeEventListener("abort", pending.onAbort);
  }

  /** The thread's job settled, the thread kept for the next. */
  #settle(thread: Thread, answer: CodeJobAnswer): void {
    const pending = thread.running;
    if (!pending || pending.job.id !== answer.id) return;
    clearTimeout(thread.timer);
    thread.running = undefined;
    thread.worker.unref();
    this.#unlisten(pending);
    pending.resolve(answer);
    this.#pump();
  }

  /** The thread ended, and its job (if any) refused with `error`. */
  #end(thread: Thread, error: Error): void {
    const at = this.#threads.indexOf(thread);
    if (at < 0) return;
    this.#threads.splice(at, 1);
    clearTimeout(thread.timer);
    const pending = thread.running;
    thread.running = undefined;
    void thread.worker.terminate().catch(() => undefined);
    if (pending) {
      this.#unlisten(pending);
      pending.reject(error);
    }
    this.#pump();
  }

  #make(): Thread {
    // No process flags: the thread needs none, and some it would inherit refuse a worker started from a file.
    const worker = new Worker(serveFile("dist/runner/code-wasm-worker.js"), { execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    const thread: Thread = { worker };
    worker.on("message", (answer: CodeJobAnswer) => this.#settle(thread, answer));
    // Named by its code (ERR_WORKER_OUT_OF_MEMORY past its heap), else its name: never its message.
    worker.on("error", (error) => {
      const code = (error as Error & { code?: unknown }).code;
      this.#end(thread, new EngineLost(`its engine thread failed (${typeof code === "string" ? code : error.name})`));
    });
    worker.on("exit", () => this.#end(thread, new EngineLost("its engine thread stopped")));
    worker.on("messageerror", (error) => this.#end(thread, new EngineLost(`its answer could not be read (${error.name})`)));
    // Unref'd after its listeners (a "message" listener refs it again): a thread holds the process open only while it
    // runs a job (#pump refs it).
    worker.unref();
    this.#threads.push(thread);
    return thread;
  }
}

// The jail speaks untrusted JSON. Check the receipt and job identity here before
// passing the outcome to the same size and transform checks as a local worker.
function validAnswer(line: Line, job: CodeJob): boolean {
  const duration = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (line.id !== job.id || !duration(line.vmMs) || !duration(line.runMs)) return false;
  if (line.ok === true) return typeof line.out === "string";
  if (line.ok !== false) return false;
  if (line.stop === "size") return typeof line.outBytes === "number" && Number.isSafeInteger(line.outBytes) && line.outBytes > job.maxBytes;
  return (line.stop === "time" || line.stop === "memory" || line.stop === "engine") && typeof line.words === "string" && line.words.length <= 2000;
}

async function jailedJob({ job, killMs, signal = new AbortController().signal }: Pending, binary: string): Promise<CodeJobAnswer> {
  const child = await scriptChild(binary, "workflow", Math.ceil(killMs / 1000) + 5, signal);
  let timer: NodeJS.Timeout | undefined;
  const stop = () => child.kill("workflow stopped");
  try {
    return await new Promise<CodeJobAnswer>((resolve, reject) => {
      child.onEnd(why => reject(signal.aborted ? signal.reason : new EngineLost(why)));
      child.onLine(line => {
        if (!validAnswer(line, job)) return child.kill("invalid workflow engine answer");
        resolve(line as CodeJobAnswer);
      });
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      timer = setTimeout(() => reject(new EngineLost("past its time", true)), killMs);
      child.send({ ...job });
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    child.kill("workflow job ended");
  }
}

const engines = new Engines();
