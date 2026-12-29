// GET /v2/live: whether this server's process is up and its event loop turns, answered from memory alone. No store, pool,
// file or network is read for it, so requests that hold every store connection, or a database that does not answer, never
// make it fail: GET /v2/health, which reads the store, is the readiness check. A timer ticks every LIVE_TICK_MS; how late
// each tick comes is how long the loop was held. A hold of AGENTRUN_LIVE_STALL_MS or more (DEFAULT_LIVE_STALL_MS) within
// the last LIVE_WINDOW_MS, or one still going when the request is answered, makes the answer 503 `failing` with
// `checks.event_loop` `stalled`; 200 `ok` otherwise. Only node's own modules load here (listen-first.ts answers it too).
import { performance } from "node:perf_hooks";

/** The variable that sets the stall bound (ms). */
export const LIVE_STALL_ENV = "AGENTRUN_LIVE_STALL_MS";
/** The loop's longest hold (ms) under which the server reads as live. A busy server's loop is held for tens to hundreds of
 *  ms at a time; 2 s is well past that, and under a runner's 5 s stop margin, so a loop held long enough to cost a
 *  runner its claims reads as stalled before it does. */
export const DEFAULT_LIVE_STALL_MS = 2_000;
/** How far back a hold counts (ms). */
export const LIVE_WINDOW_MS = 5_000;
/** How often the timer ticks (ms). */
export const LIVE_TICK_MS = 250;

/** AGENTRUN_LIVE_STALL_MS as ms: a number of 1 or more, else DEFAULT_LIVE_STALL_MS (unset, empty, or not such a number). */
export function liveStallMsOf(env: NodeJS.ProcessEnv): number {
  const given = env[LIVE_STALL_ENV]?.trim();
  const ms = given ? Number(given) : Number.NaN;
  return Number.isFinite(ms) && ms >= 1 ? Math.floor(ms) : DEFAULT_LIVE_STALL_MS;
}

/** GET /v2/live's answer: its body says nothing of the server but whether its loop turns. */
export type Live = { status: "ok" | "failing"; checks: { event_loop: "ok" | "stalled" } };

/** The answer while the loop turns: the process answered, so it is up. */
export const LIVE_OK: Live = { status: "ok", checks: { event_loop: "ok" } };

/** Measures how long the event loop is held, from how late a timer's ticks come. `now` (ms, monotonic) and `tickMs` are a
 *  test's to set; a test calls tick() itself instead of start(). */
export class LoopWatch {
  readonly stallMs: number;
  readonly #now: () => number;
  readonly #tickMs: number;
  readonly #windowMs: number;
  #last: number;
  /** Each tick within the window: when it came and how late (0 for one on time). */
  #holds: { at: number; ms: number }[] = [];
  #timer: NodeJS.Timeout | undefined;
  /** Told of each hold of stallMs or more, once it is over (onStall). */
  #stalls: ((heldMs: number) => void)[] = [];

  constructor({ stallMs = DEFAULT_LIVE_STALL_MS, now = () => performance.now(), tickMs = LIVE_TICK_MS, windowMs = LIVE_WINDOW_MS }: { stallMs?: number; now?: () => number; tickMs?: number; windowMs?: number } = {}) {
    this.stallMs = stallMs;
    this.#now = now;
    this.#tickMs = tickMs;
    this.#windowMs = windowMs;
    this.#last = now();
  }

  /** Ticks every tickMs from now on; the timer never holds the process open. */
  start(): this {
    if (this.#timer) return this;
    this.#last = this.#now();
    this.#timer = setInterval(() => this.tick(), this.#tickMs);
    this.#timer.unref();
    return this;
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Tells `told` of each hold of stallMs or more, with how long it was (ms), at the tick that ends it: the work under
   *  way then, or ended within it, is what held the loop (loop-doing.ts). A listener's throw is its own. */
  onStall(told: (heldMs: number) => void): void {
    this.#stalls.push(told);
  }

  /** One tick: how late it came since the one before is a hold of the loop. */
  tick(): void {
    const at = this.#now();
    const late = at - this.#last - this.#tickMs;
    this.#last = at;
    this.#holds.push({ at, ms: Math.max(0, late) });
    this.#forget(at);
    if (late < this.stallMs) return;
    for (const told of this.#stalls) {
      try {
        told(late);
      } catch {
        // Its own.
      }
    }
  }

  /** The loop's longest hold within the window, a hold still going (the tick that is late now) among them. */
  heldMs(): number {
    const at = this.#now();
    this.#forget(at);
    let held = Math.max(0, at - this.#last - this.#tickMs);
    for (const hold of this.#holds) held = Math.max(held, hold.ms);
    return held;
  }

  /** The loop's lag: the 99th percentile of how late its ticks came within the window, a hold still going (the tick that
   *  is late now) among them; 0 with none. With a tick every LIVE_TICK_MS a 5 s window holds about 20, so it is near the
   *  longest. Load shedding reads it (load-shed.ts). */
  lagMs(): number {
    const at = this.#now();
    this.#forget(at);
    const late = [...this.#holds.map((hold) => hold.ms), Math.max(0, at - this.#last - this.#tickMs)].sort((a, b) => a - b);
    return late[Math.min(late.length - 1, Math.ceil(0.99 * late.length) - 1)]!;
  }

  /** How long the loop was held within the window, all its holds together (a hold still going among them), in ms. A
   *  loop held for most of the window is behind; one hold of a second in it is not. Load shedding reads it (load-shed.ts). */
  busyMs(): number {
    const at = this.#now();
    this.#forget(at);
    const from = at - this.#windowMs;
    // A hold ended at its tick and began `ms` before it; only its part within the window counts.
    const within = (end: number, ms: number) => Math.max(0, end - Math.max(end - ms, from));
    return this.#holds.reduce((sum, hold) => sum + within(hold.at, hold.ms), within(at, Math.max(0, at - this.#last - this.#tickMs)));
  }

  /** The part within the window of the loop's longest single hold (a hold still going among them), in ms. Load shedding
   *  takes it out of busyMs, so one stall alone is never a loop behind however long it was (load-shed.ts). */
  longestMs(): number {
    const at = this.#now();
    this.#forget(at);
    const from = at - this.#windowMs;
    const within = (end: number, ms: number) => Math.max(0, end - Math.max(end - ms, from));
    return this.#holds.reduce((longest, hold) => Math.max(longest, within(hold.at, hold.ms)), within(at, Math.max(0, at - this.#last - this.#tickMs)));
  }

  answer(): Live {
    return this.heldMs() >= this.stallMs ? { status: "failing", checks: { event_loop: "stalled" } } : LIVE_OK;
  }

  #forget(at: number): void {
    while (this.#holds.length && this.#holds[0]!.at <= at - this.#windowMs) this.#holds.shift();
  }
}
