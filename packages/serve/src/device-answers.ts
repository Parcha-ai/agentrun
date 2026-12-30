// An answer a person gives from the device they hold, beside their words: the kinds this server takes, which a question
// may ask for (`wants`) and an answer hands over (`given`). Off by default. The server alone reads the setting: it keeps
// the kinds on each run it starts, so the run's tool names them on every claim, and it shows and takes only those that
// are on now. A question that wants something can always be answered in words, so a client that knows none of this can too.
import { DEVICE_KINDS, type DeviceKind, LIVE, type Offer } from "./device-kinds/index.js";

export const DEVICE_ANSWERS_ENV = "AGENTRUN_DEVICE_ANSWERS";
/** A place shared while the agent works (live-place.ts): 1 on; unset, empty or 0 off. */
export const LIVE_LOCATION_ENV = "AGENTRUN_LIVE_LOCATION";

/** The kinds in `value`, each once and in one order; any other entry is left out. */
export const deviceKindsOf = (value: unknown): readonly DeviceKind[] =>
  Array.isArray(value) ? DEVICE_KINDS.filter((kind) => value.includes(kind)) : [];

/** The kinds the operator turned on, separated by commas; none when unset. Throws, in words that name the setting, for a
 *  kind there is none of. */
export function deviceAnswersFrom(text: string | undefined): readonly DeviceKind[] {
  const named = (text ?? "").split(",").map((kind) => kind.trim()).filter(Boolean);
  const unknown = named.find((kind) => !(DEVICE_KINDS as readonly string[]).includes(kind));
  if (unknown !== undefined) throw new Error(`${DEVICE_ANSWERS_ENV} names ${JSON.stringify(unknown)}: the kinds are ${DEVICE_KINDS.join(", ")}`);
  return deviceKindsOf(named);
}

/** What a stored list offers: its kinds, and live beside location alone. */
export const offersOf = (value: unknown): readonly Offer[] => {
  const kinds = deviceKindsOf(value);
  return kinds.includes("location") && (value as unknown[]).includes(LIVE) ? [...kinds, LIVE] : kinds;
};

/** What a run's questions may ask for on a server that offers `server`: what the run was started with (`launch`), and no
 *  more. A launch that does not say leaves it to the server: one that was offered nothing, on a computer that ends with it,
 *  or one from before launches said so. */
export const offeredTo = (server: readonly Offer[] | undefined, launch: readonly Offer[] | undefined): readonly Offer[] =>
  (server ?? []).filter((offer) => launch === undefined || launch.includes(offer));

/** Whether the operator turned the live place on. Throws, in words that name both settings, where it can't be. */
export function liveLocationFrom(text: string | undefined, kinds: readonly DeviceKind[]): boolean {
  const value = (text ?? "").trim();
  if (value === "" || value === "0") return false;
  if (value !== "1") throw new Error(`${LIVE_LOCATION_ENV} is ${JSON.stringify(value)}: it is 1 (on) or 0 (off)`);
  if (!kinds.includes("location")) throw new Error(`${LIVE_LOCATION_ENV}=1 needs location in ${DEVICE_ANSWERS_ENV}: a place shared while an agent works begins with an answer that gives one. Set ${DEVICE_ANSWERS_ENV}=location too, or leave ${LIVE_LOCATION_ENV} out`);
  return true;
}
