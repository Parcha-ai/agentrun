// OpenCode (harness opencode) off on a server that serves others (serves-others.ts servesOthers), and wherever AgentRun
// can't tell that it serves its owner alone: a runner in a process of its own counts as serving others. A plugin OpenCode
// loads runs on the runner's host as the runner's user, which reads what is the server's (its store, its sealed key, other
// runs' folders), and OpenCode installs its plugin package, with no lock for that package's dependencies, each time a
// session starts. openCodeRefusal is the one place that decides it and words it; every entry asks it: an agent's create
// and save, a template's apply, a revision made current, a run's start (inline or of a saved agent), a runner's claim, and
// the harness list (its offer not available, with why). A save is refused with a 422 (runnable.ts blockersOf, from the
// offer's notAllowed), a run's start with a 409, and a claim fails before any process or folder of the run is made.
import type { HarnessCapability, HarnessId } from "./harness.js";
import { servesOthers, type ServesOthersFacts } from "./serves-others.js";

/** The harness this module turns off. */
export const OPENCODE: HarnessId = "opencode";

/** Why OpenCode does not run here, in words: a save's 422, a run's 409, a claim's failure and its offer's reason. */
export const OPENCODE_OFF = "OpenCode (harness opencode) is off on a server that serves others: its plugins run on the server's host and it installs an unlocked plugin package at every session start. An agent on it runs only on an AgentRun server bound to loopback on your own machine, without a public URL or the API-only profile, with its runner beside it.";

/** Why `harness` does not run for the server `facts` describe (serves-others.ts), in words: OPENCODE_OFF for OpenCode on
 *  a server that serves others; undefined for any other harness, or for OpenCode where it runs. The one check every entry
 *  makes (the module's head). */
export async function openCodeRefusal(harness: string | undefined, facts: ServesOthersFacts): Promise<string | undefined> {
  if (harness !== OPENCODE) return undefined;
  return (await servesOthers(facts)) ? OPENCODE_OFF : undefined;
}

/** `offers` as a server whose openCodeRefusal is `refusal` offers them: with one, OpenCode not available, in its words,
 *  with no model, key or install of its own, and `notAllowed`, so a save naming it is refused rather than warned of
 *  (runnable.ts blockersOf). Every other offer as it is, and every offer without one. */
export function offersOff(offers: HarnessCapability[], refusal: string | undefined): HarnessCapability[] {
  if (refusal === undefined) return offers;
  return offers.map((offer) => {
    if (offer.id !== OPENCODE) return offer;
    const { keys: _keys, installs: _installs, needs: _needs, noModelRuns: _noModelRuns, ...rest } = offer;
    return { ...rest, available: false, reason: refusal, notAllowed: true, default_model: null, models: [], ready_models: [], free_models: [] };
  });
}
