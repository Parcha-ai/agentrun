// Whether anyone can answer the agent's browser hand-over (pi-browser's browser_request_handoff) on this server. An
// API-only server (AGENTRUN_API_ONLY=1) serves neither the run's live view nor its hand-back (api-only.ts API_ONLY_ROUTES
// holds neither getRunBrowser nor handBackRunBrowser), so an ask there would park the run on an answer no one can give.
// The server says so in its store at its start, and the run's browser, on whatever runner claims it, reads it there when
// it binds: a runner need not carry the server's switch. The ask is then refused at once, in words that tell the agent to
// go on without a person, and the run never waits on it. A runner from before this reads nothing and still asks.
import { isObject } from "./validate.js";

/** The settings key the fact is held under, as `{ api_only: true }`, while the server serves the API-only profile. */
export const BROWSER_NO_PERSON_KEY = "browser.no_person";

/** Why the ask is refused, as the agent reads it after pi-browser's "No person could take the browser: ". */
export const NO_PERSON_WORDS = "this server serves the run API alone, with no live view and no hand-back, so no person can answer a hand-over here. Find what you needed another way (another source, or a page that needs no sign-in), or say in your answer what you could not reach";

type SettingsReader = { settings: { get(key: string): Promise<unknown> } };
type SettingsWriter = { settings: { put(key: string, value: unknown): Promise<void>; remove(key: string): Promise<void> } };

/** Writes the fact when the server serves the API-only profile; removes it otherwise, so a server that leaves the profile
 *  takes its asks again. */
export async function holdBrowserNoPerson(store: SettingsWriter, apiOnly: boolean): Promise<void> {
  if (apiOnly) await store.settings.put(BROWSER_NO_PERSON_KEY, { api_only: true });
  else await store.settings.remove(BROWSER_NO_PERSON_KEY);
}

/** Whether the store says no person can answer a hand-over here. No store, or one that cannot be read, says nothing:
 *  the ask is taken as before. */
export async function browserNoPerson(store: SettingsReader | undefined): Promise<boolean> {
  if (!store) return false;
  const held = await store.settings.get(BROWSER_NO_PERSON_KEY).catch(() => undefined);
  return isObject(held) && held.api_only === true;
}

/** pi-browser's HandoffPort on a server where no person can answer: every ask refused at once, in NO_PERSON_WORDS, and
 *  nothing written, so the run never waits on it. An outcome is asked only of an ask that was taken, which none is. */
export const noPersonHandoff = {
  request: async (): Promise<{ refused: string }> => ({ refused: NO_PERSON_WORDS }),
  outcome: async (): Promise<"expired"> => "expired",
};
