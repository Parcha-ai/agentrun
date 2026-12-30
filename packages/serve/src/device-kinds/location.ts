// Where the person is, once. Rounded to two decimals, about a kilometre, unless the question asked for the exact place.
import { type DeviceKindSpec, isTime, unknownField } from "./kind.js";

const ACCURACY_MAX = 10_000_000;
const ROUNDED_M = 1000;
const AHEAD_MS = 120_000;
type Place = { latitude: number; longitude: number; accuracy_m: number; at: string };
const FIELDS = ["latitude", "longitude", "accuracy_m", "at"] as const;
const rounded = (value: number) => Number(value.toFixed(2)) === value;
const inside = (value: unknown, low: number, high: number) => typeof value === "number" && value >= low && value <= high;

export const location: DeviceKindSpec<{ exact?: true }> = {
  tool: "location is where they are now, once: about a kilometre around them unless you also set exact. "
    + "When your answer depends on where they are now (somewhere near them, the way from here, the weather here) and they named no place, ask for it before you search; don't ask them to type it. "
    + "If they say no or answer in words, go on from what they say, ask for a place in words if you still need one, and don't ask for their location again.",
  asks: {
    tool: { exact: { type: "boolean", description: "With wants location, when about a kilometre is not enough: the exact spot. The person decides which they give." } },
    served: { exact: { const: true, description: "The question asks for the exact place. Absent, a place is given rounded to two decimals, about a kilometre: more is 422. Where it is asked for, a rounded one is taken too." } },
    read: (item) => (item.exact === true ? { exact: true } : {}),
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
  check: (given, { exact }) => {
    const unknown = unknownField(given, FIELDS);
    if (unknown) return unknown;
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
  line: (given) => {
    const { latitude, longitude, accuracy_m, at } = given as Place;
    // Rounded numbers are never better than their rounding, whatever the device said of its own.
    const within = Math.round(rounded(latitude) && rounded(longitude) ? Math.max(accuracy_m, ROUNDED_M) : accuracy_m);
    return `where they were at ${at}: latitude ${latitude}, longitude ${longitude}, within about ${within} m`;
  },
  stays: "where a person is",
};
