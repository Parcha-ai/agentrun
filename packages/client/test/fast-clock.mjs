// A clock that runs `speed` times faster than the wall, so a test can play minutes of a server's restart in a second:
// Date.now runs `speed` times faster from the moment it is installed, and setTimeout waits `speed` times less. What
// reads one reads the other, as the client's pauses and budgets do, so the client sees the time it would see. Installed
// in the test's own process (`fastClock(speed)` returns its undo), or in a child's with `--import` of
// fast-clock-preload.mjs.
export function fastClock(speed) {
  const now = Date.now;
  const set = globalThis.setTimeout;
  const start = now();
  Date.now = () => Math.floor(start + (now() - start) * speed);
  globalThis.setTimeout = (fn, ms, ...args) => set(fn, Math.max(0, Number(ms) || 0) / speed, ...args);
  return () => {
    Date.now = now;
    globalThis.setTimeout = set;
  };
}
