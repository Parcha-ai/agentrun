/**
 * The wait before a call that may run at most once: its line in the log first. Codex writes a call's `function_call` line
 * before it runs the call (codex 0.164.0, `handle_output_item_done`), through an asynchronous rollout writer, so the line
 * can reach the file after Codex already asked the harness to run the call. On a busy or slow sandbox disk that takes
 * well over a second. The barrier keeps looking for it, with a growing pause, until a time bound: a call declined here
 * reaches the model as a refusal it has to work around, so the bound is set for a slow disk, not a typical one.
 */

/** How long a barrier looks for a call's line before it declines the call, ms. */
export const BARRIER_WAIT_MS = 15_000;
/** The first pause between two looks, ms; each next one doubles, up to `BARRIER_MAX_PAUSE_MS`. */
const BARRIER_FIRST_PAUSE_MS = 50;
/** The longest pause between two looks, ms. */
const BARRIER_MAX_PAUSE_MS = 500;

/** One look: `true` the line is there, `false` stop looking (the call is declined at once), `undefined` not yet. */
export type Look = () => Promise<boolean | undefined>;

/**
 * Look until `look` says yes or no, or `waitMs` has passed, or `signal` is aborted. True: the line came. The first look
 * always runs, so a bound of 0 still finds a line that is already there. An abort ends the pause it lands in, and no
 * look runs after it: a stopped drive is never asked to sync again, and its barrier never admits a call.
 */
export async function untilLogged(look: Look, waitMs: number, signal?: AbortSignal): Promise<boolean> {
  const end = Date.now() + Math.max(0, waitMs);
  for (let pause = BARRIER_FIRST_PAUSE_MS; ; pause = Math.min(pause * 2, BARRIER_MAX_PAUSE_MS)) {
    const seen = await look();
    if (seen !== undefined) return seen;
    const left = end - Date.now();
    if (left <= 0 || signal?.aborted) return false;
    await pauseFor(Math.min(pause, left), signal);
    if (signal?.aborted) return false;
  }
}

/** Wait `ms`, or until `signal` is aborted, whichever comes first. */
export function pauseFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
