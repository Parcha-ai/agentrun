// The kinds of answer a person can give from their device, one table: a new kind is one file here and one line below.
import type { DeviceKindSpec } from "./kind.js";
import { location } from "./location.js";

const KINDS = { location };
export type DeviceKind = keyof typeof KINDS;
/** What a question may carry beside `wants`. */
export type Asks = { exact?: true };
/** What a person hands over, as its kind's `given` says. */
export type Given = Record<string, unknown>;

export const DEVICE_KINDS = Object.keys(KINDS) as readonly DeviceKind[];
export const kindSpec = (kind: DeviceKind): DeviceKindSpec<Asks> => KINDS[kind];
/** The names of every field a question may carry beside `wants`. */
export const ASKS = DEVICE_KINDS.flatMap((kind) => Object.keys(kindSpec(kind).asks?.served ?? {})) as readonly (keyof Asks)[];

/** Whether a run of `messages` (its command rows) was given what stays with it. */
export const holdsWhatStays = (messages: readonly { readonly body?: unknown }[]): boolean =>
  messages.some((one) => givesWhatStays((one.body as { answers?: unknown } | null | undefined)?.answers));

/** Whether an answer among `answers` (as a message keeps them) gave what stays with its run: read by the kind's own field,
 *  as the question it answered is not kept with it. */
export const givesWhatStays = (answers: unknown): boolean =>
  Array.isArray(answers) && answers.some((one) => one?.given && DEVICE_KINDS.some((kind) => kindSpec(kind).stays && kindSpec(kind).mark in one.given));
