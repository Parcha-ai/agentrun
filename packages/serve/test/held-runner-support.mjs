// Holds on a server's runners, for a test that loses one at a step it names, or has one claim read two messages.
/** A short lease, so that a lost runner's run is claimed again soon. */
export const LOST = { leaseMs: 6_000, renewEveryMs: 500, stopMarginMs: 1_000 };
/** A step that waits until it is opened. */
export const gate = () => { let open; const opened = new Promise((resolve) => (open = resolve)); return { opened, open }; };

/** Holds on a run's runners: while `claims` is set, a claim waits for it before it reaches the store; from the first commit
 *  that `after` picks on, the first runner's later commits wait, and `reached` says one does, until `release()`.
 *  `queued` opens once the first runner has handed pi a message, which waits there for the turn under way to take it. */
export function holds(t) {
  const held = { claims: undefined, after: undefined, reached: gate(), rest: gate(), queued: gate() };
  held.release = () => { held.claims?.open(); held.claims = undefined; held.after = undefined; held.rest.open(); };
  t.after(held.release);
  let runners = 0, landed = false;
  held.watchRunnerStore = (store) => {
    for (const [on, key] of [[store.runs, "claimMany"], [store, "claim"]]) {
      const own = on[key].bind(on);
      on[key] = async (...args) => { await held.claims?.opened; return own(...args); };
    }
    if (runners++ > 0) return;
    const journal = store.journal.bind(store);
    store.journal = (...claim) => new Proxy(journal(...claim), {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (key !== "commit") return value.bind(target);
        return async (...args) => {
          if (landed) { held.reached.open(); await held.rest.opened; }
          const result = await value.apply(target, args);
          if (args[0].flat().some((one) => one.type === "submission" && one.value?.requestId?.startsWith("agentrun:command:"))) held.queued.open();
          landed ||= held.after?.(args[0].flat()) === true;
          return result;
        };
      },
    });
  };
  return held;
}
