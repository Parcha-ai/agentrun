// The kinds of answer a person can give from their device, one table: a new kind is one file here and one line below.
import { calendar_entry, type EntryAsks, free_times, type FreeAsks } from "./calendar.js";
import { confirm } from "./confirm.js";
import { contact } from "./contact.js";
import type { DeviceKindSpec } from "./kind.js";
import { location } from "./location.js";

const KINDS = { location, contact, free_times, calendar_entry, confirm };
export type DeviceKind = keyof typeof KINDS;
/** What a question may carry beside `wants`. */
export type Asks = { exact?: true; fields?: ("phone" | "email")[] } & FreeAsks & EntryAsks;
/** What a person hands over, as its kind's `given` says. */
export type Given = Record<string, unknown>;

export const DEVICE_KINDS = Object.keys(KINDS) as readonly DeviceKind[];
export const kindSpec = (kind: DeviceKind): DeviceKindSpec<Asks> => KINDS[kind];
/** The most a `given` holds, as JSON, in a kind that names no `size` of its own; and the most in any. */
const GIVEN_MAX = 4_000;
export const givenMax = (kind: DeviceKind): number => kindSpec(kind).size ?? GIVEN_MAX;
export const ANY_GIVEN_MAX = Math.max(...DEVICE_KINDS.map(givenMax));
/** The names of every field a question may carry beside `wants`. */
export const ASKS = DEVICE_KINDS.flatMap((kind) => Object.keys(kindSpec(kind).asks?.served ?? {})) as readonly (keyof Asks)[];

/** The kinds whose answer stays with the run it was given to. */
export const STAYING: readonly DeviceKind[] = DEVICE_KINDS.filter((kind) => kindSpec(kind).stays !== undefined);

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
