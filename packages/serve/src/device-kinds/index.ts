// The kinds of answer a person can give from their device, one table: a new kind is one file here and one line below.
import { contact } from "./contact.js";
import type { DeviceKindSpec } from "./kind.js";
import { location } from "./location.js";
export { LIVE_TOOL } from "./location.js";

const KINDS = { location, contact };
export type DeviceKind = keyof typeof KINDS;
/** What a question may carry beside `wants`. */
export type Asks = { exact?: true; live?: true; fields?: ("phone" | "email")[] };
/** That a question may ask for the person's place while the agent works (live-place.ts). It stands beside the kinds, in
 *  what the server and a run's launch offer, and is none of them: nothing `wants` it. */
export const LIVE = "live_location";
/** What a run's questions may ask for: the kinds, and whether a place may be shared live. */
export type Offer = DeviceKind | typeof LIVE;
/** What a person hands over, as its kind's `given` says. */
export type Given = Record<string, unknown>;

export const DEVICE_KINDS = Object.keys(KINDS) as readonly DeviceKind[];
export const kindSpec = (kind: DeviceKind): DeviceKindSpec<Asks> => KINDS[kind];
/** The names of every field a question may carry beside `wants`. */
export const ASKS = DEVICE_KINDS.flatMap((kind) => [...Object.keys(kindSpec(kind).asks?.served ?? {}), ...(kindSpec(kind).live ? ["live"] : [])]) as readonly (keyof Asks)[];
/** What a question that wants `kind` carries beside it, of the agent's `item`, on a server that offers `offers`. */
export const asksOf = (kind: DeviceKind, item: Record<string, unknown>, offers: readonly Offer[]): Asks =>
  ({ ...kindSpec(kind).asks?.read(item), ...(offers.includes(LIVE) && kindSpec(kind).live && item.live === true ? { live: true } : {}) });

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
