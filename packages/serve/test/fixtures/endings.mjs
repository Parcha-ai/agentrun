// What a test ends with, the last step given first, each awaited before the next: a session is stopped, and its processes
// gone, before the folder it was given is removed. `t.after` runs its steps in the order they were given, and one that
// throws keeps the rest from running: a folder removed under a live CLI fails, and the session it left open keeps the file
// from ending. Here every step runs, each for at most a minute, and what any of them threw fails the test.
const given = new WeakMap();

/** Runs `step` as test `t` ends, before every step given to it earlier. */
export function endsWith(t, step) {
  const steps = given.get(t);
  if (steps) return void steps.push(step);
  const first = [step];
  given.set(t, first);
  t.after(() => endAll(first));
}

/** Runs `step`, and throws, naming it, once it has taken `limitMs`: one that never ends keeps no other from running. */
async function ended(step, limitMs) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`an ending was not done after ${limitMs} ms: ${String(step).replace(/\s+/g, " ").slice(0, 200)}`)), limitMs);
  });
  try {
    await Promise.race([step(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `steps`, the last first, each whatever the others threw; then throws what was thrown: alone, or all of it. */
export async function endAll(steps, { limitMs = 60_000 } = {}) {
  const thrown = [];
  while (steps.length > 0) {
    try {
      await ended(steps.pop(), limitMs);
    } catch (error) {
      thrown.push(error);
    }
  }
  if (thrown.length === 1) throw thrown[0];
  if (thrown.length > 1) throw new AggregateError(thrown, `${thrown.length} of the test's endings failed: ${thrown.map((error) => error?.message ?? String(error)).join("; ")}`);
}
