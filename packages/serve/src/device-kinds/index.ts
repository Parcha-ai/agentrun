// The kinds of answer a person can give from their device, one table: a new kind is one file here and one line below.
import { calendar_entry, type EntryAsks, free_times, type FreeAsks } from "./calendar.js";
import { confirm } from "./confirm.js";
import { contact } from "./contact.js";
import type { DeviceKindSpec } from "./kind.js";
import { location } from "./location.js";
export { LIVE_TOOL } from "./location.js";

const KINDS = { location, contact, free_times, calendar_entry, confirm };
export type DeviceKind = keyof typeof KINDS;
/** What a question may carry beside `wants`. */
export type Asks = { exact?: true; live?: true; fields?: ("phone" | "email")[] } & FreeAsks & EntryAsks;
/** That a question may ask for the person's place while the agent works (live-place.ts). It stands beside the kinds, in
 *  what the server and a run's launch offer, and is none of them: nothing `wants` it. */
export const LIVE = "live_location";
/** That a kind whose answer stays with its run is asked for with the word that the answer may stay in files: a question
 *  is read by it on a run whose files outlast it (offeredTo). No server offers it, and no launch keeps it among its kinds. */
export const TOLD = "answers_told";
/** What such a question says in `stays`, and the answer that gives something says back in `told`. */
export const IN_FILES = "workspace_files";
/** What a run's questions may ask for: the kinds, whether a place may be shared live, and whether the person is told. */
export type Offer = DeviceKind | typeof LIVE | typeof TOLD;
/** What a person hands over, as its kind's `given` says. */
export type Given = Record<string, unknown>;

export const DEVICE_KINDS = Object.keys(KINDS) as readonly DeviceKind[];
export const kindSpec = (kind: DeviceKind): DeviceKindSpec<Asks> => KINDS[kind];
/** The most a `given` holds, as JSON, in a kind that names no `size` of its own; and the most in any. */
const GIVEN_MAX = 4_000;
export const givenMax = (kind: DeviceKind): number => kindSpec(kind).size ?? GIVEN_MAX;
export const ANY_GIVEN_MAX = Math.max(...DEVICE_KINDS.map(givenMax));
/** The names of every field a question may carry beside `wants`. */
export const ASKS = DEVICE_KINDS.flatMap((kind) => [...Object.keys(kindSpec(kind).asks?.served ?? {}), ...(kindSpec(kind).live ? ["live"] : [])]) as readonly (keyof Asks)[];
/** What a question that wants `kind` carries beside it, of the agent's `item`, on a server that offers `offers`. Undefined:
 *  nothing could be given to a question like that (DeviceKindSpec.asks). */
export const asksOf = (kind: DeviceKind, item: Record<string, unknown>, offers: readonly Offer[], redact: (words: string) => string): Asks | undefined => {
  const { asks, live } = kindSpec(kind), read = asks ? asks.read(item, redact) : {};
  return read && { ...read, ...(offers.includes(LIVE) && live && item.live === true ? { live: true } : {}) };
};

/** The kinds whose answer stays with the run it was given to. */
export const STAYING: readonly DeviceKind[] = DEVICE_KINDS.filter((kind) => kindSpec(kind).stays !== undefined);

/** Whether what is given to a question that `offer` allows stays with the run: a place shared while it works does too. */
export const stays = (offer: Offer): boolean => offer === LIVE || (STAYING as readonly Offer[]).includes(offer);

/** The kinds a run on its agent's one folder may ask for, where its agent's other runs read what it is given: each is
 *  named here, so a kind made later is not asked for there until somebody has said that it may be. */
const FOR_ONE_FOLDER: readonly Offer[] = ["calendar_entry", "confirm"];
export const forOneFolder = (offer: Offer): boolean => FOR_ONE_FOLDER.includes(offer);

/** The first kind a run of `messages` (its command rows) was given that stays with it. */
export function holdsWhatStays(messages: readonly { readonly body?: unknown }[]): DeviceKind | undefined {
  for (const one of messages) {
    const kind = givesWhatStays((one.body as { answers?: unknown } | null | undefined)?.answers);
    if (kind) return kind;
  }
  return undefined;
}

/** The first kind among `answers` (as a message keeps them) that stays with its run: read by the kind's own field, as the
 *  question it answered is not kept with it. */
export function givesWhatStays(answers: unknown): DeviceKind | undefined {
  if (!Array.isArray(answers)) return undefined;
  for (const one of answers) {
    const kind = one?.given && STAYING.find((each) => kindSpec(each).mark in one.given);
    if (kind) return kind;
  }
  return undefined;
}
