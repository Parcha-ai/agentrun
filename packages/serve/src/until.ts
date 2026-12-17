/** `work`'s answer, or `signal`'s reason as soon as it aborts: a wait shared by callers (a connection, a piece being
 *  pulled) is never held by one that stopped. */
export function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    // Starting the work can itself abort the signal. Still observe a later rejection of that work.
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
