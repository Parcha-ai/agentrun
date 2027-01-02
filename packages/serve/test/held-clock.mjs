/**
 * The test's own clock over a script's deadlines: Date.now, setTimeout and AbortSignal.timeout stand still until `tick`.
 * `waiting()`: the delays of the timers still to fire, in the order they were armed. `armed()`: settles when the next one
 * is armed. `restore()`: the real clock again.
 */
export function heldClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const held = new Map();
  let next = Promise.withResolvers();
  // The held timers, each kept while it waits. timers.reset() puts the real functions back over these two: as t.mock
  // methods they would be restored a second time when the test ends, putting the held ones back for the tests after.
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  globalThis.setTimeout = (run, ms, ...args) => {
    const timer = set(() => (held.delete(timer), run(...args)), ms);
    held.set(timer, ms);
    next.resolve();
    next = Promise.withResolvers();
    return timer;
  };
  globalThis.clearTimeout = (timer) => (held.delete(timer), clear(timer));
  // Node's mock timers don't drive this one: here it is a held setTimeout.
  const abortTimeout = t.mock.method(AbortSignal, "timeout", (ms) => {
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
    return deadline.signal;
  });
  return {
    tick: (ms) => t.mock.timers.tick(ms),
    waiting: () => [...held.values()],
    armed: () => next.promise,
    restore() {
      abortTimeout.mock.restore();
      t.mock.timers.reset();
    },
  };
}
