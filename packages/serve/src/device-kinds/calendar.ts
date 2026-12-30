// Out of the person's calendar and into it: when they are free, never what is in it; and an entry they put in themselves.
import { type DeviceKindSpec, isTime, unknownField } from "./kind.js";

type Json = Record<string, unknown>;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const isDay = (value: unknown): value is string => typeof value === "string" && DAY.test(value) && new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) === value;
const when = (description: string) => ({ type: "string", description });

export type Hours = { from: string; to: string };
export type FreeAsks = { from?: string; to?: string; hours?: Hours };
/** What a phone looks at of each day when the question names no hours. */
const HOURS: Hours = { from: "08:00", to: "20:00" };
const isHours = (value: unknown): value is Hours => {
  const { from, to } = (value ?? {}) as Json;
  return typeof from === "string" && CLOCK.test(from) && typeof to === "string" && (CLOCK.test(to) || to === "24:00") && from < to;
};

/** By the span's own clock, as the server knows no better one: it lies in one day, in its hours, and in what was asked. */
function inside(span: unknown, { from, to, hours = HOURS }: FreeAsks): boolean {
  if (typeof span !== "object" || span === null || unknownField(span as Json, ["from", "to"])) return false;
  const { from: start, to: end } = span as Json;
  if (!isTime(start) || !isTime(end) || !(Date.parse(start) < Date.parse(end)) || !from || !to) return false;
  const day = start.slice(0, 10), next = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  const until = end.slice(0, 10) === day ? end.slice(11, 16) : end.slice(0, 10) === next && end.slice(11, 16) === "00:00" ? "24:00" : "";
  if (!until || start.slice(11, 16) < hours.from || until > hours.to) return false;
  return isDay(from) ? day >= from && day <= to : Date.parse(start) >= Date.parse(from) && Date.parse(end) <= Date.parse(to);
}

export const free_times: DeviceKindSpec<FreeAsks> = {
  tool: "free_times is when they are free, out of their phone's calendar, from the day `from` to the day `to`, 31 days at most: only free times, never what is in the calendar. "
    + "Ask for it before you propose a time for something they take part in. If they say no or answer in words, go on from what they say and don't ask for it again. "
    + "The times come only from the calendars the person counts as their own on that phone: others may not have been looked at. So say \"by your calendar you're free\", never \"you're free\".",
  asks: {
    tool: {
      from: when("With wants free_times: the first day, like 2027-01-04."), to: when("With wants free_times: the last day, whole."),
      hours: { type: "object", additionalProperties: false, properties: { from: { type: "string" }, to: { type: "string" } }, description: "With wants free_times: the hours of each day to look at by their clock, like {\"from\": \"09:00\", \"to\": \"18:00\"}. Absent, 08:00 to 20:00." },
    },
    served: {
      from: when("The first day asked about, or a moment."), to: when("The last day asked about, whole, or a moment."),
      hours: { type: "object", additionalProperties: false, required: ["from", "to"], properties: { from: { type: "string" }, to: { type: "string" } }, description: "The hours of each day asked about, by the device's clock. Absent, 08:00 to 20:00." },
    },
    read: ({ from, to, hours }) => ((isDay(from) && isDay(to) && from <= to) || (isTime(from) && isTime(to) && Date.parse(from) < Date.parse(to)) ? { from, to, ...(isHours(hours) && { hours: { from: hours.from, to: hours.to } }) } : {}),
  },
  mark: "free",
  given: {
    type: "object", additionalProperties: false, required: ["free"],
    properties: { free: { type: "array", items: { type: "object", additionalProperties: false, required: ["from", "to"], properties: { from: { type: "string", format: "date-time" }, to: { type: "string", format: "date-time" } } } } },
    description: "For `free_times`: when the person is free in the days and hours the question asked about, each within one day, by the calendars they count as their own on that device. Empty: at no time. A run it was given to can't be exported (`not_exportable`), and nothing is learned from it.",
  },
  check: (given, asks) => unknownField(given, ["free"])
    ?? (given.free === undefined ? { field: "free", reason: "missing" } : !Array.isArray(given.free) ? { field: "free", reason: "wrong_type" } : given.free.every((one) => inside(one, asks)) ? undefined : { field: "free", reason: "not_allowed" }),
  line: ({ free }, { from, to, hours = HOURS }) => {
    const spans = (free as { from: string; to: string }[]).map((one) => `${one.from} to ${one.to}`);
    return `when they are free by the calendars they count as their own (others may not have been looked at), from ${from} to ${to}, looked at between ${hours.from} and ${hours.to}: ${spans.join("; ") || "at no time"}`;
  },
  // When somebody is busy or away is as private as where they are.
  stays: "when a person is free",
};

export type EntryAsks = { title?: string; start?: string; end?: string; place?: string; all_day?: true };
const MOST = 200;
/** It stands on the person's card as one line and reads as it is written. */
const oneLine = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.length <= MOST && !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value);

export const calendar_entry: DeviceKindSpec<EntryAsks> = {
  tool: "calendar_entry proposes one entry for their calendar: set title, start and end, and place if there is one. They see it, may change it, and add it themselves; you learn that it was added, not what they changed. "
    + "Use it once a time is settled, never to ask whether a time suits them.",
  asks: {
    tool: {
      title: when("With wants calendar_entry: the entry's title, one line."),
      start: when("With wants calendar_entry: its start with the offset, like 2027-01-04T15:00:00+01:00; a day like 2027-01-04 with all_day."), end: when("With wants calendar_entry: its end, written as start; with all_day the last day."),
      place: when("With wants calendar_entry: where, one line."), all_day: { type: "boolean", description: "With wants calendar_entry: whole days." },
    },
    served: {
      title: when("The proposed entry's title."), start: when("Its start, a moment; a day where `all_day`."), end: when("Its end, a moment; where `all_day` the last day."),
      place: when("Where it is."), all_day: { const: true, description: "Whole days." },
    },
    read: ({ title, start, end, place, all_day }) => {
      const good = all_day === true ? isDay(start) && isDay(end) && start <= end : isTime(start) && isTime(end) && Date.parse(start) <= Date.parse(end);
      return good && oneLine(title) ? { title, start: start as string, end: end as string, ...(oneLine(place) && { place }), ...(all_day === true && { all_day }) } : {};
    },
  },
  mark: "added",
  given: {
    type: "object", additionalProperties: false, required: ["added"], properties: { added: { const: true } },
    description: "For `calendar_entry`: the person says they added the entry. What stands in their calendar isn't told, and they may have changed it.",
  },
  check: (given) => unknownField(given, ["added"]) ?? (given.added === undefined ? { field: "added", reason: "missing" } : given.added !== true ? { field: "added", reason: "wrong_type" } : undefined),
  line: (_, { title }) => `they say they added ${title ? `"${title}"` : "the entry"} to their calendar; they may have changed it first`,
};
