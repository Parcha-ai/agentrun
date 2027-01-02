// The builds of ended runs' answers (kept-answers.ts), a few at a time. Such a build reads the run's whole journal and
// renders it, so the server makes `places` of them at once and at most `perWorkspace` of one workspace's. A free place
// goes to the build that has waited longest of a workspace under its share.
//
// Requests for one answer share its build. One that comes before the build began takes what it makes; one that comes while
// it is under way waits for its end and looks for the kept answer again, and those it finds none for share one more build,
// begun after all of them asked. So no request takes an answer read before it asked.
//
// At most `waiting` requests of one workspace wait at once, for a place or for another's build to end; one more is refused.
// A request waits at most `waitMs` in all, for another's build of its answer to end and for its own to begin, then is
// refused 503 `unavailable` with Retry-After; one whose build can begin at once is never refused. One that asked not to
// wait (`Prefer: wait=0`) is refused the same at once when no place is free or another's build of its answer is under way;
// a place, or a kept answer, it gets as any other does. One whose client has gone waits no longer, and a build nobody waits
// for any more never begins. One that has begun holds its place until it ends, whoever has gone, or for `holdMs`: one still
// under way then goes on without a place, for those who took it alone, and a request that comes later begins another.
//
// A build runs in the async context of the request that asked for it (its workspace, workspace-scope.ts), also one that
// waited in line and begins as another's ends. One that requests share runs in the first's.
import { AsyncResource } from "node:async_hooks";
import { ApiError } from "./errors.js";
import { logLine } from "./log-line.js";

/** The bounds in force (a test sets others). */
export const endedBuilds = { places: 3, perWorkspace: 2, waiting: 8, waitMs: 15_000, holdMs: 60_000 };
/** A wait for a place longer than this is said in the log. */
const SAID_MS = 2_000;
/** A full run read that took longer than this says where the time went. */
const STEPS_MS = 1_000;
/** What a request refused a place is told to wait. */
export const RETRY_MS = 5_000;

type Step = "journal_ms" | "rows_ms" | "view_ms" | "computer_ms" | "cost_ms";

/** One clock per build. Charge each interval to the step being awaited, even if other work overlaps it.
 *  Round elapsed boundaries, not durations, so the differences together never exceed the total. */
export class EndedBuildSteps {
  #start = 0;
  #last = 0;
  #step?: Step;
  readonly #times: Partial<Record<Step, number>> = {};
  entries?: number;

  begin(): void {
    this.#start = performance.now();
  }

  next(step?: Step, now = performance.now()): void {
    const elapsed = Math.round(now - this.#start);
    if (this.#step) this.#times[this.#step] = (this.#times[this.#step] ?? 0) + elapsed - this.#last;
    this.#step = step;
    this.#last = elapsed;
  }

  finish(log: (line: string) => void): void {
    const now = performance.now();
    if (now - this.#start <= STEPS_MS) return;
    this.next(undefined, now);
    const fields: Record<string, number> = { took_ms: this.#last, ...this.#times };
    if (this.entries !== undefined) fields.entries = Math.ceil(this.entries / 100) * 100;
    log(logLine("ended_build_steps", fields));
  }
}

type Flight = {
  /** The requests that wait for it or take it. */
  askers: number;
  /** When it began, by the tick requests are counted with; undefined while it waits for a place. */
  begun?: number;
  /** Its workspace; undefined when it takes no place. */
  readonly workspace: string | undefined;
  readonly begin: () => void;
  /** Settled as it begins, as its place is free again, and as what it makes. */
  readonly started: Promise<void>;
  readonly over: Promise<void>;
  readonly done: Promise<unknown>;
};

/** One request for a build. `signal`: aborted when its client has gone. `now`: it waits for no place and no other's build.
 *  `quiet`: it has an answer without this build, so its refusal is not said in the log. */
export type Waiter = { readonly signal?: AbortSignal; readonly now?: boolean; readonly quiet?: boolean; readonly steps?: EndedBuildSteps };
/** When a request asked: by the tick builds are counted with, and by the clock its wait is counted on. */
export type Asked = { readonly tick: number; readonly at: number };

/** What a request got: what its build made, or that one under way ended and the kept answer is to be looked for again.
 *  `waited`: time passed for another's build, so what the request may read is to be checked anew. */
export type Joined<T> = { readonly waited: boolean } & ({ readonly made: T } | { readonly again: true });

const READS_FULL = "reads_full";
/** Whether `error` refused a request for want of a place. */
export const placesFull = (error: unknown): boolean => error instanceof ApiError && (error.extra.details as { reason?: unknown } | undefined)?.reason === READS_FULL;

const gone = () => new ApiError("unavailable", "The client closed this request before it was answered.");

/** The refusal of a request no place served. */
export const readsFull = (): ApiError => new ApiError("unavailable", `This server builds the answers of ended runs a few at a time, and this one still waits for its turn: try again in ${RETRY_MS / 1000} s.`, { retry_after_ms: RETRY_MS, details: { reason: READS_FULL } }, { "retry-after": String(RETRY_MS / 1000) });

/** `promise`, or a rejection once `signal` aborts or `ms` passed (then `late`'s). */
function within<T>(promise: Promise<T>, signal: AbortSignal | undefined, ms?: number, late?: () => Error): Promise<T> {
  if (signal?.aborted) return Promise.reject(gone());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(gone());
    const timer = ms === undefined ? undefined : setTimeout(() => reject(late!()), ms);
    signal?.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    });
  });
}

export class EndedBuilds {
  readonly #flights = new Map<string, Flight>();
  /** The builds that wait for a place, the one that has waited longest first. */
  readonly #line: Flight[] = [];
  /** The places taken, by workspace. */
  readonly #taken = new Map<string, number>();
  #places = 0;
  /** The requests that wait, by workspace. */
  readonly #waiting = new Map<string, number>();
  #ticks = 0;

  constructor(private readonly log: (line: string) => void = () => {}) {}

  /** The moment a request asks, for `join`. */
  ask(): Asked {
    return { tick: ++this.#ticks, at: performance.now() };
  }

  /** What `build` makes for answer `key`, shared with the other requests for it. `asked`: when this one did (ask).
   *  `workspace`: whose place the build takes, or undefined for none. */
  async join<T>(key: string, asked: Asked, workspace: string | undefined, build: () => Promise<T>, waiter: Waiter = {}): Promise<Joined<T>> {
    const { signal } = waiter;
    let flight = this.#flights.get(key);
    if (waiter.now && flight?.begun !== undefined) throw this.#refused(asked.at, waiter);
    if (flight?.begun !== undefined && flight.begun < asked.tick) {
      await this.#waits(workspace, asked, waiter, () => this.#inTime(flight!.over, asked, waiter));
      return { again: true, waited: true };
    }
    const shared = flight !== undefined;
    flight ??= this.#start(key, workspace, build, waiter.steps);
    flight.askers++;
    try {
      const waited = flight.begun === undefined;
      if (waited) await this.#waits(workspace, asked, waiter, () => this.#begun(flight!, asked, waiter));
      return { made: (await within(flight.done, signal)) as T, waited: waited || shared };
    } finally {
      if (--flight.askers === 0 && flight.begun === undefined) {
        this.#line.splice(this.#line.indexOf(flight), 1);
        this.#flights.delete(key);
      }
    }
  }

  /** `wait`, counted among `workspace`'s, or refused past `waiting` of them. */
  async #waits(workspace: string | undefined, asked: Asked, waiter: Waiter, wait: () => Promise<void>): Promise<void> {
    if (workspace === undefined) return wait();
    const waiting = this.#waiting.get(workspace) ?? 0;
    if (waiting >= endedBuilds.waiting) throw this.#refused(asked.at, waiter);
    this.#waiting.set(workspace, waiting + 1);
    try {
      await wait();
    } finally {
      const left = this.#waiting.get(workspace)! - 1;
      if (left) this.#waiting.set(workspace, left);
      else this.#waiting.delete(workspace);
    }
  }

  #say(event: string, since: number, level?: string): void {
    this.log(logLine(event, { waited_ms: Math.round(performance.now() - since), in_line: this.#line.length, places_taken: this.#places, ...(level ? { level } : {}) }));
  }

  /** The refusal of a request that waited since `since`, said in the log unless it is `quiet`. */
  #refused(since: number, { quiet }: Waiter): ApiError {
    if (!quiet) this.#say("ended_build_refused", since, "warn");
    return readsFull();
  }

  /** `promise`, or the refusal once `waitMs` have passed since the request asked. */
  #inTime(promise: Promise<void>, { at }: Asked, waiter: Waiter): Promise<void> {
    return within(promise, waiter.signal, Math.max(0, at + endedBuilds.waitMs - performance.now()), () => this.#refused(at, waiter));
  }

  /** Waits for `flight` to begin, and says in the log a long wait or the refusal after it. */
  async #begun(flight: Flight, asked: Asked, waiter: Waiter): Promise<void> {
    if (waiter.now) throw this.#refused(asked.at, waiter);
    await this.#inTime(flight.started, asked, waiter);
    if (performance.now() - asked.at > SAID_MS) this.#say("ended_build_waited", asked.at);
  }

  #start<T>(key: string, workspace: string | undefined, build: () => Promise<T>, steps?: EndedBuildSteps): Flight {
    let started!: () => void;
    let ended!: () => void;
    let done!: (made: Promise<unknown>) => void;
    const begins = new Promise<void>((resolve) => (started = resolve));
    const over = new Promise<void>((resolve) => (ended = resolve));
    const made = new Promise<unknown>((resolve) => (done = resolve));
    // Every one of its requests may have gone by the time it fails.
    made.catch(() => {});
    const flight: Flight = {
      askers: 0, workspace, started: begins, over, done: made,
      // Bound here, in the asking request's turn: #next calls it from the turn of the build that freed the place.
      begin: AsyncResource.bind(() => {
        flight.begun = ++this.#ticks;
        started();
        let holds = true;
        const letGo = () => {
          if (!holds) return;
          holds = false;
          clearTimeout(timer);
          this.#flights.delete(key);
          if (workspace !== undefined) this.#free(workspace);
          ended();
        };
        const timer = setTimeout(() => {
          this.log(logLine("ended_build_slow", { held_ms: endedBuilds.holdMs, in_line: this.#line.length, places_taken: this.#places, level: "warn" }));
          letGo();
        }, endedBuilds.holdMs);
        timer.unref();
        steps?.begin();
        done((async () => build())().finally(() => {
          try {
            steps?.finish(this.log);
          } finally {
            letGo();
          }
        }));
      }),
    };
    this.#flights.set(key, flight);
    if (workspace === undefined) flight.begin();
    else {
      this.#line.push(flight);
      this.#next();
    }
    return flight;
  }

  #free(workspace: string): void {
    this.#places--;
    const left = this.#taken.get(workspace)! - 1;
    if (left) this.#taken.set(workspace, left);
    else this.#taken.delete(workspace);
    this.#next();
  }

  /** Begins the builds there are places for. */
  #next(): void {
    while (this.#places < endedBuilds.places) {
      const at = this.#line.findIndex(({ workspace }) => (this.#taken.get(workspace!) ?? 0) < endedBuilds.perWorkspace);
      if (at < 0) return;
      const [flight] = this.#line.splice(at, 1);
      this.#places++;
      this.#taken.set(flight!.workspace!, (this.#taken.get(flight!.workspace!) ?? 0) + 1);
      flight!.begin();
    }
  }
}
