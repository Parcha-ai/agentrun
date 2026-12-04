// EXPERIMENTAL (pane-loop.ts): what uses a pane, counted in one place. A TUI attached, a model request on its way, a
// request in the sandbox: each is a use from its start to its end. The pane is idle for the time since its last use
// ended, and never while one runs; it parks once idle for its bound.
import type { AttachTouch } from "./codex-attach.js";

export class PaneActivity {
  #using = 0;
  #last: number;
  /** The most uses that ran at once. */
  peak = 0;

  constructor(now: number = Date.now()) {
    this.#last = now;
  }

  /** A use that starts now and ends at `end(at)`: what a session and its parts are handed. */
  readonly touch: AttachTouch = {
    start: () => {
      this.#using += 1;
      this.peak = Math.max(this.peak, this.#using);
    },
    end: (at: number) => {
      this.#using = Math.max(0, this.#using - 1);
      this.#last = Math.max(this.#last, at);
    },
  };

  /** A use that took no time (the session's start). */
  used(at: number): void {
    this.#last = Math.max(this.#last, at);
  }

  /** The uses running now. */
  get using(): number {
    return this.#using;
  }

  /** How long the pane has been idle at `now`: 0 while a use runs. */
  idleFor(now: number): number {
    return this.#using > 0 ? 0 : Math.max(0, now - this.#last);
  }
}
