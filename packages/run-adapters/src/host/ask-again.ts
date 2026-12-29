// A gateway's refusal of the run's own key while other requests of the same run are open there: the refused request waits
// until they have ended and is asked once more, and the gateway's second answer stands. Requests that come meanwhile go
// after the ones that wait, so what waits is asked with nothing of the run open.

/** How long after the last open request ended the waiting one is asked: a gateway settles an answer just after its end. */
const SETTLE_MS = 2_000;
/** The longest one waits to be asked again; past it the gateway's refusal stands (as run-booking.ts WAIT_STALL_MS). */
export const ASK_AGAIN_WITHIN_MS = 10 * 60_000;

/** The run's requests at its gateway, each known by an object of its own. */
export interface AskLine {
  /** Resolves once none waits to be asked again, or `signal` aborts: before a request is first sent. */
  turn(signal: AbortSignal): Promise<void>;
  /** `request` was sent, or sent again: it is open until `ended`. */
  sent(request: object): void;
  /** `request` was refused. False at once when none of the run's others is open or waits. Else resolves when it may be
   *  asked again (true, and it is open), or once `signal` aborts or ASK_AGAIN_WITHIN_MS have passed (false). Until `answered`, it keeps its place in line. */
  again(request: object, signal: AbortSignal): Promise<boolean>;
  /** The gateway answered `request`'s second ask: those behind it go on. */
  answered(request: object): void;
  /** `request` is over, however it ended. */
  ended(request: object): void;
}

function askLine(): AskLine {
  const open = new Set<object>();
  const waiting: object[] = [];
  const looks = new Set<() => void>();
  const changed = (): void => {
    for (const look of [...looks]) look();
  };
  const until = (ready: () => boolean, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
    const look = (): void => {
      if (!signal.aborted && !ready()) return;
      looks.delete(look);
      signal.removeEventListener("abort", look);
      resolve();
    };
    looks.add(look);
    signal.addEventListener("abort", look);
    look();
  });
  const settles = (signal: AbortSignal): Promise<void> => new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, SETTLE_MS);
    signal.addEventListener("abort", done);
  });
  const leave = (request: object): void => {
    const at = waiting.indexOf(request);
    if (at !== -1) waiting.splice(at, 1);
    changed();
  };
  return {
    turn: (signal) => until(() => waiting.length === 0, signal),
    sent: (request) => void open.add(request),
    again: async (request, signal) => {
      open.delete(request);
      if (open.size === 0 && waiting.length === 0) return false;
      waiting.push(request);
      changed();
      const late = new AbortController();
      const timer = setTimeout(() => late.abort(), ASK_AGAIN_WITHIN_MS);
      const over = AbortSignal.any([signal, late.signal]);
      await until(() => waiting[0] === request && open.size === 0, over);
      await settles(over);
      clearTimeout(timer);
      if (over.aborted) {
        leave(request);
        return false;
      }
      open.add(request);
      return true;
    },
    answered: leave,
    ended: (request) => {
      open.delete(request);
      leave(request);
    },
  };
}

const lines = new WeakMap<object, AskLine>();

/** The line of the run that books on `booking`: every proxy of a session is given the same one (its model tiers' too). */
export function askLineOf(booking: object): AskLine {
  let line = lines.get(booking);
  if (!line) lines.set(booking, (line = askLine()));
  return line;
}
