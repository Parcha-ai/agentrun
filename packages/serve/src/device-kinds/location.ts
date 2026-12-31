// Where the person is, once, or while the agent works where the question asked for that and they said yes (live-place.ts).
// Rounded to two decimals, about a kilometre, unless the question asked for the exact place.
import { type DeviceKindSpec, isTime, unknownField } from "./kind.js";

/** The tool that reads the newest place while it is shared (live-place-tool.ts). */
export const LIVE_TOOL = "person_location";
/** The longest one call of it waits. */
export const WAIT_MOST_S = 60;
const ACCURACY_MAX = 10_000_000;
const ROUNDED_M = 1000;
const AHEAD_MS = 120_000;
/** Older than this, a place says where they were, not where they are. */
export const OLD_MS = 2 * 60_000;
export const ago = (ms: number): string => (ms < 120_000 ? `${Math.max(0, Math.round(ms / 1000))} s ago` : `${Math.floor(ms / 60_000)} min ago`);
type Place = { latitude: number; longitude: number; accuracy_m: number; at: string };
const FIELDS = ["latitude", "longitude", "accuracy_m", "at"] as const;
const rounded = (value: number) => Number(value.toFixed(2)) === value;
const inside = (value: unknown, low: number, high: number) => typeof value === "number" && value >= low && value <= high;

/** What an answer's words say of a place that is shared, and of one that is not though its question asked for that. */
export const SHARED = `. They share it while you work, at most an hour, and it ends when somebody else writes: read the newest with ${LIVE_TOOL}`;
export const ONE_PLACE = ". It is this one place: they do not share where they go from there";

export const location: DeviceKindSpec<{ exact?: true; live?: true }> = {
  tool: "location is where they are now, once: about a kilometre around them unless you also set exact. "
    + "When your answer depends on where they are now (somewhere near them, the way from here, the weather here) and they named no place, ask for it before you search; don't ask them to type it. "
    + "If they say no or answer in words, go on from what they say, ask for a place in words if you still need one, and don't ask for their location again.",
  asks: {
    tool: { exact: { type: "boolean", description: "With wants location, when about a kilometre is not enough: the exact spot. The person decides which they give." } },
    served: { exact: { const: true, description: "The question asks for the exact place. Absent, a place is given rounded to two decimals, about a kilometre: more is 422. Where it is asked for, a rounded one is taken too." } },
    read: (item) => (item.exact === true ? { exact: true } : {}),
  },
  live: {
    tool: { live: { type: "boolean", description: "With wants location, only when they move while you work and your answer has to follow them: their newest place while you work, at most an hour, read with the " + LIVE_TOOL + " tool. The person decides whether they share it, may stop at any time, and it ends when somebody else writes." } },
    served: { const: true, description: "The question asks for the person's place while the agent works, not only once. An answer whose `given` has `live: true` begins it; one without gives the one place and shares nothing." },
    given: { const: true, description: "Only where the question has `live`: the person shares their place while the agent works, at most an hour; it ends when somebody else writes to the run. PUT /runs/{run_id}/location sends the newest, DELETE ends it." },
  },
  mark: "latitude",
  given: {
    type: "object", additionalProperties: false, required: [...FIELDS],
    properties: {
      latitude: { type: "number", minimum: -90, maximum: 90 }, longitude: { type: "number", minimum: -180, maximum: 180 },
      accuracy_m: { type: "number", minimum: 0, maximum: ACCURACY_MAX }, at: { type: "string", format: "date-time" },
    },
    description: "For `location`: where the person was at `at`, within `accuracy_m` metres. A run it was given to can't be exported (`not_exportable`), and nothing is learned from it.",
  },
  check: (given, { exact, live }) => {
    const unknown = unknownField(given, live ? [...FIELDS, "live"] : FIELDS);
    if (unknown) return unknown;
    if (given.live !== undefined && given.live !== true) return { field: "live", reason: "wrong_type" };
    const missing = FIELDS.find((field) => given[field] === undefined);
    if (missing) return { field: missing, reason: "missing" };
    if (!inside(given.latitude, -90, 90)) return { field: "latitude", reason: "wrong_type" };
    if (!inside(given.longitude, -180, 180)) return { field: "longitude", reason: "wrong_type" };
    if (!inside(given.accuracy_m, 0, ACCURACY_MAX)) return { field: "accuracy_m", reason: "wrong_type" };
    if (!isTime(given.at)) return { field: "at", reason: "wrong_type" };
    // Its own clock may be a little ahead of this one's, never a time to come. An old one is the agent's to weigh: it is told.
    if (Date.parse(given.at) > Date.now() + AHEAD_MS) return { field: "at", reason: "not_allowed" };
    const finer = exact ? undefined : (["latitude", "longitude"] as const).find((field) => !rounded(given[field] as number));
    return finer && { field: finer, reason: "not_allowed" };
  },
  line: (given, asked) => {
    const { latitude, longitude, at } = given as Place;
    const within = Math.round(withinOf(given));
    const age = Date.now() - Date.parse(at);
    return `where they were at ${at}: latitude ${latitude}, longitude ${longitude}, within about ${within} m`
      + (given.live === true && age > OLD_MS ? `. It is their last known place, from ${ago(age)}, so they may be elsewhere now` : "")
      + (given.live === true ? SHARED : asked.live ? ONE_PLACE : "");
  },
  stays: "where a person is",
};

/** Within how many metres a place is. Rounded numbers are never better than their rounding, whatever the device said of its own. */
export const withinOf = (given: Record<string, unknown>): number => (isExact(given) ? (given.accuracy_m as number) : Math.max(given.accuracy_m as number, ROUNDED_M));

/** Whether a place's numbers are finer than about a kilometre. */
export const isExact = (given: Record<string, unknown>): boolean => !rounded(given.latitude as number) || !rounded(given.longitude as number);
