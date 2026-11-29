// A server's stop on SIGINT and SIGTERM (cli.ts). One stop: a terminal's Ctrl-C reaches the server twice within
// milliseconds (its process group, and the npx command passing it on), as a process manager's stop can (systemd signals
// every process of the unit), so a repeat within `repeatMs` is that same stop. A later one is a person who wants out
// now: it stops at once. So does a stop that runs past its deadline, its runs' drain bound and a margin, so a stop
// never hangs. Either way the cut runs resume on the next start, and the line says so. The first signal says one line
// (stopLine), so a platform's drain or eviction shows in the log even when the stop ends cleanly.

/** What the stop needs: the server's close, what it waits on, the exit (with its code) and where a line goes. The clock
 *  and the timer default to the process's. */
export type StopDeps = {
  close(): Promise<void>;
  stopping(): { runs: number; boundMs: number };
  done(code: number): void;
  say(line: string): void;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => void;
};

/** A repeat within this long is the same stop. */
export const REPEAT_MS = 1_000;
/** How long past its runs' drain bound a stop may take before it stops at once. */
export const DEADLINE_MARGIN_MS = 15_000;

/** The line a stop's first signal says: its name, the runs it drains and its bound in whole seconds. */
export function stopLine(signal: NodeJS.Signals, runs: number, boundMs: number): string {
  if (runs === 0) return `${signal}: stopping, no runs to drain`;
  return `${signal}: stopping, draining ${runs} ${runs === 1 ? "run" : "runs"} for up to ${Math.ceil(boundMs / 1000)} s`;
}

/** The handler for SIGINT and SIGTERM, given the signal's name. It exits once: 0 when the close ends, 130 when it stops at
 *  once. `askedAt`: when the stop was asked, when earlier than this call (a signal during the start, cli.ts), so a second
 *  signal is timed from the first. */
export function stopOnSignals(deps: StopDeps, { repeatMs = REPEAT_MS, marginMs = DEADLINE_MARGIN_MS } = {}): (signal: NodeJS.Signals, askedAt?: number) => void {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((run: () => void, ms: number) => void setTimeout(run, ms).unref());
  let stopAt: number | undefined;
  let over = false;
  const end = (code: number, line?: string) => {
    if (over) return;
    over = true;
    if (line !== undefined) deps.say(line);
    deps.done(code);
  };
  const stopNow = (why: string) => {
    const { runs } = deps.stopping();
    end(130, `${why}; runs resume on the next start${runs > 0 ? ` (${runs} ${runs === 1 ? "was" : "were"} running)` : ""}`);
  };
  return (signal: NodeJS.Signals, askedAt?: number) => {
    if (stopAt !== undefined) {
      if (now() - stopAt >= repeatMs) stopNow("stopping now");
      return;
    }
    stopAt = askedAt ?? now();
    const { runs, boundMs } = deps.stopping();
    deps.say(stopLine(signal, runs, boundMs));
    setTimer(() => stopNow("the stop passed its deadline, stopping now"), boundMs + marginMs);
    void deps.close().then(() => end(0));
  };
}

/** The stop of a command that ends by itself once asked (import, eval-template), on SIGINT and SIGTERM from `hook` to
 *  `unhook`: the first signal runs `asked` (its line) and aborts `signal`; a repeat up to `REPEAT_MS` after it is that
 *  same stop; a later one exits 130 at once. The clock and the exit default to the process's. */
export function stopOnce(asked: () => void, { now = Date.now, exit = (code: number): void => process.exit(code) } = {}): { signal: AbortSignal; hook: () => void; unhook: () => void } {
  const stop = new AbortController();
  let stoppedAt = 0;
  const onStop = () => {
    if (stop.signal.aborted) {
      if (now() - stoppedAt > REPEAT_MS) exit(130);
      return;
    }
    stoppedAt = now();
    asked();
    stop.abort();
  };
  return {
    signal: stop.signal,
    hook: () => void process.on("SIGINT", onStop).on("SIGTERM", onStop),
    unhook: () => void process.off("SIGINT", onStop).off("SIGTERM", onStop),
  };
}
