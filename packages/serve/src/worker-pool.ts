// Work off the server's event loop: one worker thread, kept for the next job, that runs one job at a time (a run file's
// cut, cut-pool.ts; a feed's parse, feed/parse-pool.ts). A job waits for its answer at most its deadline, counted from
// its call, its wait behind another job included. Past it the job is refused (its pool's error), never answered some
// other way: a job still queued is dropped, and a job running is stopped by terminating its worker, which the next job
// makes anew. A worker that fails or stops refuses the job it held. It never holds a process open: it is unref'd, and a
// job waiting on it is held by its own timer.
import { Worker, type ResourceLimits } from "node:worker_threads";

/** A worker's answer read: its value, or the name of what failed (never words that may quote the job's text). */
export type PoolAnswer<Value> = { value: Value } | { failed: string };

/** The error a job past its deadline is refused with. `alone`: it had the worker from its call, waiting behind none. */
export type Late = (why: string, alone: boolean) => Error;

export type PoolOptions<Value> = {
  /** The job's noun in a refusal's words ("cut": "the cut did not finish within 300 ms"). */
  noun: string;
  /** The error a job not served is refused with, from its words. */
  unserved: (why: string) => Error;
  /** The error a job past its deadline is refused with, from its words, when it is not unserved's. */
  late?: Late;
  /** A reply the worker posted (one that carries its job's `id`) read as its answer. */
  answer: (reply: { id: number }) => PoolAnswer<Value>;
  /** The worker's heap limits, when it has any: past them it fails and refuses the job it held. */
  resourceLimits?: ResourceLimits;
  /** What runs the pool's file when it is no thread of this process: a process of its own (row-cut-pool.ts). One that
   *  throws refuses the job. */
  make?: (url: URL, job: object) => PoolWorker;
  /** Each job gets a worker of its own, let go when the job is settled: one made to the job's measure (make). */
  once?: boolean;
};

/** What a pool asks of the worker it posts its jobs to: a Worker's own, or a child process's in its shape. */
export type PoolWorker = Pick<Worker, "terminate" | "unref"> & {
  postMessage(job: object): void;
  on(event: "message", listener: (reply: { id: number }) => void): unknown;
  on(event: "error" | "messageerror", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: () => void): unknown;
};

type Pending<Value> = {
  readonly job: { id: number };
  readonly resolve: (value: Value) => void;
  readonly reject: (error: Error) => void;
  /** This job's error past its deadline, when it has its own (the pool's late, else unserved). */
  readonly late?: Late;
  /** No job ran or waited as this one was asked. */
  readonly alone: boolean;
  timer?: NodeJS.Timeout;
};

export class WorkerPool<Job extends object, Value> {
  readonly #url: URL;
  readonly #options: PoolOptions<Value>;
  #worker: PoolWorker | undefined;
  #running: Pending<Value> | undefined;
  readonly #queue: Pending<Value>[] = [];
  #next = 1;

  constructor(url: URL, options: PoolOptions<Value>) {
    this.#url = url;
    this.#options = options;
  }

  /** Load the same unref'd worker a job would use, without posting a job or waiting for imports. */
  warm(): void {
    try {
      this.#worker ??= this.#make({});
    } catch {
      // A real job still creates its worker and reports any failure through the usual path.
    }
  }

  /** The worker let go when no job runs or waits, its heap with it: the next job makes a new one. */
  rest(): void {
    if (this.#running || this.#queue.length) return;
    const idle = this.#worker;
    this.#worker = undefined;
    void idle?.terminate();
  }

  /** `job` run in the worker (posted with an `id` its reply names), or refused past `timeMs`: with `late`'s error when
   *  given, else the pool's. */
  run(job: Job, timeMs: number, late?: Late): Promise<Value> {
    return new Promise<Value>((resolve, reject) => {
      const pending: Pending<Value> = { job: { ...job, id: this.#next++ }, resolve, reject, late, alone: this.#running === undefined && this.#queue.length === 0 };
      pending.timer = setTimeout(() => this.#late(pending, timeMs), timeMs);
      this.#queue.push(pending);
      this.#pump();
    });
  }

  #late(pending: Pending<Value>, timeMs: number): void {
    const at = this.#queue.indexOf(pending);
    if (at >= 0) this.#queue.splice(at, 1);
    else if (this.#running === pending) {
      // The only way to stop a job mid-run: the worker goes with it, and the next job makes a new one.
      this.#running = undefined;
      const stopped = this.#worker;
      this.#worker = undefined;
      void stopped?.terminate();
    } else return;
    pending.reject((pending.late ?? this.#options.late ?? this.#options.unserved)(`the ${this.#options.noun} did not finish within ${timeMs} ms`, pending.alone));
    this.#pump();
  }

  #pump(): void {
    if (this.#running || this.#queue.length === 0) return;
    const pending = this.#queue.shift()!;
    this.#running = pending;
    try {
      this.#worker ??= this.#make(pending.job);
      this.#worker.postMessage(pending.job);
    } catch (error) {
      // A worker that can't be made (no thread left to start one), or a job it can't be handed: the job is refused now,
      // never left to its deadline, and never thrown out of the timer or message that pumped it, where it would end the
      // server.
      this.#settle({ failed: `its worker could not take the ${this.#options.noun} (${error instanceof Error ? error.name : "error"})` });
    }
  }

  /** The running job settled: its value, or refused with `failed`'s words. */
  #settle(answer: { value: Value } | { failed: string }): void {
    const done = this.#running!;
    this.#running = undefined;
    clearTimeout(done.timer);
    if (this.#options.once) {
      const spent = this.#worker;
      this.#worker = undefined;
      void spent?.terminate();
    }
    if ("failed" in answer) done.reject(this.#options.unserved(answer.failed));
    else done.resolve(answer.value);
    this.#pump();
  }

  #make(job: object): PoolWorker {
    // No process flags: the worker needs none, and some it would inherit refuse a worker started from a file.
    const made: PoolWorker = this.#options.make?.(this.#url, job) ?? new Worker(this.#url, { execArgv: [], ...(this.#options.resourceLimits ? { resourceLimits: this.#options.resourceLimits } : {}) });
    made.on("message", (reply: { id: number }) => {
      if (made !== this.#worker || this.#running?.job.id !== reply.id) return;
      // A reply its pool can't read is the job's failure, never thrown out of this listener, where it would end the server.
      let answer: PoolAnswer<Value>;
      try {
        answer = this.#options.answer(reply);
      } catch (error) {
        answer = { failed: error instanceof Error ? error.name : "error" };
      }
      this.#settle("failed" in answer ? { failed: `the ${this.#options.noun} failed (${answer.failed})` } : answer);
    });
    const lost = (why: string) => {
      // A worker this pool already let go (terminated at a deadline) says nothing of the jobs after it.
      if (made !== this.#worker) return;
      this.#worker = undefined;
      if (this.#running) this.#settle({ failed: why });
    };
    // Named by its code when it has one (ERR_WORKER_OUT_OF_MEMORY past its heap limits), else by its name: never its message.
    made.on("error", (error) => {
      const code = (error as Error & { code?: unknown }).code;
      lost(`its worker failed (${typeof code === "string" ? code : error.name})`);
    });
    made.on("exit", () => lost("its worker stopped"));
    // A reply this thread can't deserialize (one nested deeper than structured clone reads): the worker runs one job at a
    // time, so it is the running job's. That job is refused now, never left to its deadline; the worker is kept.
    made.on("messageerror", (error) => {
      if (made === this.#worker && this.#running) this.#settle({ failed: `its reply could not be read (${error.name})` });
    });
    // Unref'd after its listeners: a "message" listener refs the worker again, and one unref'd before it held the process
    // open for good. A job waiting on it is held by its own deadline timer.
    made.unref();
    return made;
  }
}
