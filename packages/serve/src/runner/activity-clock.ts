// The session's one activity clock: what keeps a pane's sandbox and its session. Its own module, with no imports, so the
// pane loop counts on it without loading the session's code (codex-attach.ts, loaded at a pane's start).

/** One kind of use of the session: one started, and it ended, at its time. */
export type AttachTouch = { start(): void; end(at: number): void };

/** The session's one activity clock. `work` is what runs for the session (a model request, a request of Codex's in the
 *  sandbox, a person's command); `attach` is a TUI connected. The sandbox goes once nothing has worked for its idle
 *  time, so it never goes while a command or a turn runs; the pane parks once, besides, no TUI has been attached for
 *  the pane's. */
export type ActivityClock = {
  readonly work: AttachTouch;
  readonly attach: AttachTouch;
  /** Whether something works now. */
  busy(): boolean;
  /** How long nothing has worked and no TUI has been attached, at `now` (0 while either holds). */
  unusedFor(now: number): number;
  /** Counts `at` as a use (the session's start), as an end of work would. */
  touched(at: number): void;
  /** Told when work starts (true) and when the last of it ends (false). */
  onWork(listener: (working: boolean) => void): () => void;
};

export function activityClock(now = Date.now()): ActivityClock {
  let working = 0;
  let attached = 0;
  let workEnded = now;
  let usedEnded = now;
  const listeners = new Set<(working: boolean) => void>();
  const tell = (on: boolean) => {
    for (const listener of [...listeners]) listener(on);
  };
  return {
    work: {
      start() {
        working += 1;
        if (working === 1) tell(true);
      },
      end(at) {
        if (working === 0) return;
        working -= 1;
        workEnded = Math.max(workEnded, at);
        usedEnded = Math.max(usedEnded, at);
        if (working === 0) tell(false);
      },
    },
    attach: {
      start() {
        attached += 1;
      },
      end(at) {
        if (attached === 0) return;
        attached -= 1;
        usedEnded = Math.max(usedEnded, at);
      },
    },
    busy: () => working > 0,
    unusedFor: (at) => (working > 0 || attached > 0 ? 0 : Math.max(0, at - usedEnded)),
    touched(at) {
      workEnded = Math.max(workEnded, at);
      usedEnded = Math.max(usedEnded, at);
    },
    onWork(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
