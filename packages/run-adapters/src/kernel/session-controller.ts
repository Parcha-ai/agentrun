import type { AdapterSession, SessionState } from "../types.js";
import { SessionHalt } from "./halt.js";

type Phase = SessionState | "turning" | "draining" | "closed";
type Turn = ReturnType<AdapterSession["turnEnd"]>;

/** The state read at open and the adapter's hooks for its current drive and resources. */
export interface SessionControllerOptions {
  /** Prefix for errors returned to the host. */
  readonly name: string;
  readonly initial: SessionState;
  /** Stop the current drive synchronously. */
  readonly halt: (reason: SessionHalt) => void;
  /** Read whether the durable log still owes a turn after an interrupt. */
  readonly holdsTurn: () => boolean;
  /** Release a process started in anticipation of the first prompt. */
  readonly releaseWarm?: () => Promise<void>;
  /** Close the host route after the turn and any warm process have drained. */
  readonly closeHost: () => Promise<void>;
}

/**
 * Create one session controller for adapter packages. This API and its
 * options may change while the other harnesses move onto it.
 *
 * Expose only `state` to session callers. The adapter uses `phase` to observe
 * work in flight and `running` to wait for the last result before admission.
 * Call `start` for each admitted turn and call its finish callback with the
 * durable state before publishing the terminal event. A halted drive can
 * still owe that event after close. It cannot reopen the session.
 */
export function createSessionController(options: SessionControllerOptions) {
  let phase: Phase = options.initial;
  let state = options.initial;
  let running: Turn | undefined;
  let closing: Promise<void> | undefined;
  let haltEpoch = 0;
  let halted = false;
  let active: symbol | undefined;
  let line: Promise<unknown> = Promise.resolve();

  // The public state records what the log owes. Closing withdraws the port
  // immediately while the last drive can still report an open turn.
  function move(next: Phase) {
    if (next === "turning") state = "idle";
    else if (next === "open_turn" || next === "idle") state = next;
    if (phase !== "closed") phase = next;
  }

  return {
    get state() { return state; },
    get phase() { return phase; },
    get running() { return running; },
    /** Compare across a drive rebuild to detect an interrupt or close during the read. */
    get haltEpoch() { return haltEpoch; },
    /** Whether an interrupt left the turn open, and nothing took it up or settled it since: a message that comes now starts
     *  nothing in it. */
    get stoppedOpen() { return halted && state === "open_turn"; },

    /** One at a time, in the order asked: what writes to the session between turns, and what starts a turn. Two at once on
     *  one drive would take the same place in its journal. `work` reads the session's state when it comes up: the one before
     *  it may have started a turn, or settled the one that was open. */
    inLine<T>(work: () => Promise<T>): Promise<T> {
      const mine = line.then(work);
      line = mine.catch(() => {});
      return mine;
    },

    start(run: (finish: (next: "idle" | "open_turn") => void) => Turn) {
      const turn = Symbol();
      active = turn;
      halted = false;
      move("turning");
      running = run((next) => {
        if (active !== turn) return;
        active = undefined;
        move(next);
      });
      return running;
    },

    /** The adapter committed an end to the open turn without sending input. */
    settled() {
      halted = false;
      move("idle");
    },

    async turnEnd() {
      if (!running) throw new Error(`${options.name}: no turn is in flight`);
      return running;
    },

    async interrupt() {
      haltEpoch += 1;
      halted = true;
      if (phase === "turning") move("draining");
      options.halt(new SessionHalt("interrupted"));
      await running?.catch(() => {});
      if (options.holdsTurn()) move("open_turn");
    },

    close() {
      haltEpoch += 1;
      move("closed");
      closing ??= (async () => {
        options.halt(new SessionHalt("closed"));
        await running?.catch(() => {});
        await options.releaseWarm?.();
        await options.closeHost();
      })();
      return closing;
    },
  };
}
