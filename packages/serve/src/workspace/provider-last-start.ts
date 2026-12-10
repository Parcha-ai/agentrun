// A computer provider's last start, as the provider list shows it beside `ready` (computers.ts ProviderView.last_start).
// `ready` says the provider is set up here (its keys, its settings, its daemon); it says nothing of whether a start of
// it works. Each create a claim makes (computer-for-claim.ts providerLaunch, at the claim or at a lazy sandbox's first
// call) keeps how it ended, past its tries, in one settings row a provider: when, and on a failure serve's sentence for
// it (provider-error-words.ts), never a word of the provider's own. A start this server stopped itself (a cancel, the
// run's stop, a tripwire, a server that can't take its machines' dial) is no start of the provider's and is not kept.
import { CAPACITY_WORDS, CapacityRefused } from "../computer-capacity.js";
import type { Settings } from "../store/index.js";
import { isOwnWords, providerErrorWords } from "./provider-error-words.js";

/** The settings key a provider's last start is kept under (its registry id): one row a provider, replaced at each end. */
export const lastStartKey = (provider: string): string => `computer.last_start.${provider}`;

/** A provider's last start as it is kept: when it ended (ms), and on a failure serve's words for it. */
export type LastStart = { readonly at: number; readonly ok: true } | { readonly at: number; readonly ok: false; readonly words: string };

/** A provider's last start as the provider list shows it: when it ended, whether it started, and why not. */
export type LastStartView = { readonly at: string; readonly ok: boolean; readonly words: string | null };

/** Where a create's end is kept: the store's settings (absent: nowhere), the provider's registry id and label, the kind
 *  it was asked for, the claim's signal (a start it cut is not the provider's), the clock and where a failed write is said. */
export type StartNote = {
  readonly settings?: Pick<Settings, "put">;
  readonly provider: string;
  readonly label: string;
  readonly kind: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
};

/** How a create's failure is kept, or undefined for one that is no failure of the provider's: a capacity refusal in
 *  serve's capacity words; any other of serve's own words (a stop, a tripwire, a server that can't take the dial) none;
 *  the provider's failure in its class's sentence. */
function failedWords(error: unknown, note: StartNote): string | undefined {
  if (error instanceof CapacityRefused) return `${note.label} could not start a ${note.kind} computer: ${CAPACITY_WORDS}.`;
  if (isOwnWords(error)) return undefined;
  return providerErrorWords(error, { provider: note.label, kind: note.kind }).words;
}

/** `launching` (a provider's create, past its tries) as it ends, its end kept under the provider's key first: the value
 *  it answers, or what it throws. A kept end that could not be written is said on `log`, and changes neither. With no
 *  `note` (a create that is no provider's start: a paired computer) nothing is kept. */
export async function noteStart<T>(launching: Promise<T>, note: StartNote | undefined): Promise<T> {
  if (!note) return launching;
  const now = note.now ?? Date.now;
  let kept: LastStart | undefined;
  try {
    const value = await launching;
    kept = { at: now(), ok: true };
    return value;
  } catch (error) {
    const words = note.signal?.aborted ? undefined : failedWords(error, note);
    if (words !== undefined) kept = { at: now(), ok: false, words };
    throw error;
  } finally {
    if (kept && note.settings) {
      const settings = note.settings;
      await Promise.resolve().then(() => settings.put(lastStartKey(note.provider), kept)).catch((error: unknown) => (note.log ?? console.warn)(`${note.label}'s last start could not be kept for the provider list: ${String((error as Error)?.message ?? error).slice(0, 200)}`));
    }
  }
}

/** The provider's last start as the provider list shows it, or null where none is kept, or what is kept is no last start
 *  (a row of another shape, or one that can't be read). */
export async function lastStartOf(settings: Pick<Settings, "get"> | undefined, provider: string): Promise<LastStartView | null> {
  if (!settings) return null;
  const kept = (await settings.get(lastStartKey(provider)).catch(() => undefined)) as { at?: unknown; ok?: unknown; words?: unknown } | null | undefined;
  if (typeof kept !== "object" || kept === null || typeof kept.at !== "number" || !Number.isFinite(kept.at)) return null;
  if (kept.ok === true) return { at: new Date(kept.at).toISOString(), ok: true, words: null };
  if (kept.ok === false && typeof kept.words === "string") return { at: new Date(kept.at).toISOString(), ok: false, words: kept.words };
  return null;
}
