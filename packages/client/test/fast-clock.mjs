// A clock that runs `speed` times faster than the wall, so a test can play minutes of a server's restart in a second:
// Date.now runs `speed` times faster from the moment it is installed, and setTimeout waits `speed` times less. What
// reads one reads the other, as the client's pauses and budgets do, so the client sees the time it would see. Installed
// in the test's own process (`fastClock(speed)` returns its undo), or in a child's with `--import` of
// fast-clock-preload.mjs.
//
// `suspendMs`: the first wait of `suspendAt` ms (a restart's Retry-After 5, by default) ends `suspendMs` late, as a wait
// in a process or tab the system suspended does: when it fires, the clock jumps that far ahead. Other timers (a
// connection's keep-alive) are left alone.
export function fastClock(speed, { suspendMs = 0, suspendAt = 5_000 } = {}) {
  const now = Date.now;
  const set = globalThis.setTimeout;
  const start = now();
  let late = 0;
  let suspended = !suspendMs;
  Date.now = () => Math.floor(start + (now() - start) * speed) + late;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const wait = Math.max(0, Number(ms) || 0);
    if (suspended || wait !== suspendAt) return set(fn, wait / speed, ...args);
    suspended = true;
    return set((...given) => ((late += suspendMs), fn(...given)), wait / speed, ...args);
  };
  return () => {
    Date.now = now;
    globalThis.setTimeout = set;
  };
}
