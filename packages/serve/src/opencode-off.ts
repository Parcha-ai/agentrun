// OpenCode (harness opencode) off where AgentRun can't tell that it serves its owner alone. A plugin OpenCode loads runs on
// the runner's host as the runner's user, which reads what is the server's (its store, its sealed key, other runs'
// folders): until its runs can't reach those, OpenCode runs on one owner's own machine alone. Off on a server that serves
// others (server.ts servesOthers: the API-only profile, a public URL, or a listener past loopback) and on one whose runs
// run on runners in processes of their own (--no-runner): its saves and run starts are refused, and its capabilities
// offer it as not available, with why. Off on a runner that is not told that the server beside it serves its owner alone
// (runner/beside.ts servesOthers), a runner in its own process among them: its claim of an OpenCode run is refused
// before any process or folder of the run is made (runner/harness-loops.ts refuseHarnessOff).
import type { HarnessCapability, HarnessId } from "./harness.js";

/** The harness this module turns off. */
export const OPENCODE: HarnessId = "opencode";

/** Why OpenCode does not run here, in one sentence: a save's 422, a run's 409, a claim's failure and its offer's reason. */
export const OPENCODE_OFF = "OpenCode (harness opencode) is off on a server that serves others until its plugins can no longer run on the server's host: an agent on it runs only on an AgentRun server bound to loopback on your own machine, without a public URL or the API-only profile, with its runner beside it.";

/** Why `harness` does not run where OpenCode is off (`off`), in words; undefined for any other harness, or where it is on. */
export const harnessOff = (harness: string | undefined, off: boolean): string | undefined => (off && harness === OPENCODE ? OPENCODE_OFF : undefined);

/** `offers` as a server where OpenCode is off offers them: OpenCode not available, in OPENCODE_OFF's words, with no model,
 *  key or install of its own, and `notAllowed`, so a save naming it is refused rather than warned of (runnable.ts
 *  blockersOf). Every other offer as it is. */
export function offersOff(offers: HarnessCapability[]): HarnessCapability[] {
  return offers.map((offer) => {
    if (offer.id !== OPENCODE) return offer;
    const { keys: _keys, installs: _installs, needs: _needs, noModelRuns: _noModelRuns, ...rest } = offer;
    return { ...rest, available: false, reason: OPENCODE_OFF, notAllowed: true, default_model: null, models: [], ready_models: [], free_models: [] };
  });
}
