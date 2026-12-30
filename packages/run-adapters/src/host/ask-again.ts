// A gateway's refusal of the run's own key while other requests of the same run are open there: the refused request waits
// until they have ended and is asked once more, and the gateway's second answer stands. Requests that come meanwhile go
// after the ones that wait, so what waits is asked with nothing of the run open.
//
// A request refused with nothing else of the run open may be asked again after each of ASK_AGAIN_GAPS_MS (mayAskLater).
// Requests that come meanwhile wait in the same line, and a stop ends the wait.

/** How long after the last open request ended the waiting one is asked: a gateway settles an answer just after its end. */
const SETTLE_MS = 2_000;
/** The longest one waits to be asked again; past it the gateway's refusal stands (as run-booking.ts WAIT_STALL_MS). */
export const ASK_AGAIN_WITHIN_MS = 10 * 60_000;
/** How long before each further ask, with nothing else of the run open (mayAskLater). */
export const ASK_AGAIN_GAPS_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 35_000];

/** LiteLLM 1.112.2's whole sentence for a key's own budget, with the cost and the budget it names. A later version may
 *  word it otherwise, and is then not asked again. The key's name and short form are not read: either may change. */
const KEY_BUDGET = /^Budget has been exceeded! Key=[\s\S]* Current cost: (\d+(?:\.\d+)?(?:e[+-]?\d+)?), Max budget: (\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/;
/** How far apart, as a share of the budget, a cost and a budget that are equal may read: a sum's rounding. */
const ROUNDING = 1e-9;

/** Whether a refusal in `words` may be asked again later: it names the key, at a cost equal to its budget, and the run
 *  has spent less than that. Equality is the sign that money may be left: what the gateway set aside for a stopped request
 *  can stand in its counter for about 60 seconds, and it then names a cost equal to the budget. A budget really spent can
 *  read the same, and is then asked until the gaps are used up. Another holder, a cost above or below, other words, a run
 *  that has spent the budget or a spend not known: no. */
export function mayAskLater(words: string, spentUsd: number | null | undefined): boolean {
  const named = KEY_BUDGET.exec(words);
  if (!named || typeof spentUsd !== "number") return false;
  const [cost, budget] = [Number(named[1]), Number(named[2])];
  return budget > 0 && Math.abs(cost - budget) <= ROUNDING * budget && budget - spentUsd > ROUNDING * budget;
}

/** The run's requests at its gateway, each known by an object of its own. */
export interface AskLine {
  /** Resolves once none waits to be asked again, or `signal` aborts: before a request is first sent. */
  turn(signal: AbortSignal): Promise<void>;
  /** `request` was sent, or sent again: it is open until `ended`. */
  sent(request: object): void;
  /** `request` was refused. False at once when none of the run's others is open or waits. Else resolves when it may be
   *  asked again (true, and it is open), or once `signal` aborts or ASK_AGAIN_WITHIN_MS have passed (false). Until `answered`, it keeps its place in line. */
  again(request: object, signal: AbortSignal): Promise<boolean>;
  /** `request`, refused, may be asked later (mayAskLater). Resolves after its next gap (true, and it keeps its place, so
   *  those that come wait behind it), or false: its gaps are used up, one before it used them all and nothing has been
   *  accepted since, the gap would pass ASK_AGAIN_WITHIN_MS from its refusal, or `signal` aborted. */
  later(request: object, signal: AbortSignal): Promise<boolean>;
  /** The gateway accepted a request of the run. */
  accepted(): void;
  /** `request` is asked no more: those behind it go on. */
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
  /** Of each refused request: when its wait began, and how many of the gaps it has had. */
  const refusals = new WeakMap<object, { since: number; gaps: number }>();
  let usedUp = false;
  const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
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
      refusals.set(request, { since: Date.now(), gaps: 0 });
      if (open.size === 0 && waiting.length === 0) return false;
      waiting.push(request);
      changed();
      const late = new AbortController();
      const timer = setTimeout(() => late.abort(), ASK_AGAIN_WITHIN_MS);
      const over = AbortSignal.any([signal, late.signal]);
      await until(() => waiting[0] === request && open.size === 0, over);
      await pause(SETTLE_MS, over);
      clearTimeout(timer);
      if (over.aborted) {
        leave(request);
        return false;
      }
      open.add(request);
      return true;
    },
    later: async (request, signal) => {
      const refusal = refusals.get(request)!;
      const gap = ASK_AGAIN_GAPS_MS[refusal.gaps];
      if (gap === undefined) usedUp = true;
      if (gap === undefined || usedUp || signal.aborted || Date.now() + gap > refusal.since + ASK_AGAIN_WITHIN_MS) return false;
      refusal.gaps += 1;
      if (!waiting.includes(request)) waiting.push(request);
      open.add(request);
      await pause(gap, signal);
      return !signal.aborted;
    },
    accepted: () => void (usedUp = false),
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
