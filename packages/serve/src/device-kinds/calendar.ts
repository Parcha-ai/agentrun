// Out of the person's calendar and into it: when they are free, never what is in it; and an entry they put in themselves.
import { type DeviceKindSpec, invisible, isTime, unknownField } from "./kind.js";

type Json = Record<string, unknown>;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const isDay = (value: unknown): value is string => typeof value === "string" && DAY.test(value) && new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) === value;
const when = (description: string) => ({ type: "string", description });

export type Hours = { from: string; to: string };
export type FreeAsks = { from?: string; to?: string; hours?: Hours; not_all?: true };
/** What a phone looks at of each day when the question names no hours. */
const HOURS: Hours = { from: "08:00", to: "20:00" };
const isHours = (value: unknown): value is Hours => {
  const { from, to } = (value ?? {}) as Json;
  return typeof from === "string" && CLOCK.test(from) && typeof to === "string" && (CLOCK.test(to) || to === "24:00") && from < to;
};

/** The most days one question can ask about, and the most free times one answer holds: six a day and some over. */
const MOST_DAYS = 31, MOST_SPANS = 200;
const DAY_MS = 86_400_000;

/** By the span's own clock, as the server knows no better one: it lies in one day, in its hours, and in what was asked. */
function inside(span: unknown, { from, to, hours = HOURS }: FreeAsks): boolean {
  if (typeof span !== "object" || span === null || unknownField(span as Json, ["from", "to"])) return false;
  const { from: start, to: end } = span as Json;
  if (!isTime(start) || !isTime(end) || !(Date.parse(start) < Date.parse(end)) || !from || !to) return false;
  const day = start.slice(0, 10), next = new Date(Date.parse(day) + DAY_MS).toISOString().slice(0, 10);
  // To the last second: 20:00:59 is after 20:00.
  const until = end.slice(0, 10) === day ? end.slice(11, 19) : end.slice(0, 10) === next && end.slice(11, 19) === "00:00:00" ? "24:00:00" : "";
  if (!until || start.slice(11, 16) < hours.from || until > `${hours.to}:00`) return false;
  return isDay(from) ? day >= from && day <= to : Date.parse(start) >= Date.parse(from) && Date.parse(end) <= Date.parse(to);
}

export const free_times: DeviceKindSpec<FreeAsks> = {
  tool: "free_times is when they are free, out of their phone's calendar, from the day `from` to the day `to`, " + MOST_DAYS + " days at most: only free times, never what is in the calendar. "
    + "Ask for it before you propose a time for something they take part in. If they say no or answer in words, go on from what they say and don't ask for it again. "
    + "The times come only from the calendars the person counts as their own on that phone: others may not have been looked at. So say \"by your calendar you're free\", never \"you're free\".",
  asks: {
    needs: `free_times needs from and to, two days like 2027-01-04, the last one not before the first and ${MOST_DAYS} days at most.`,
    tool: {
      from: when("With wants free_times: the first day, like 2027-01-04."), to: when("With wants free_times: the last day, whole."),
      hours: { type: "object", additionalProperties: false, properties: { from: { type: "string" }, to: { type: "string" } }, description: "With wants free_times: the hours of each day to look at by their clock, like {\"from\": \"09:00\", \"to\": \"18:00\"}. Absent, 08:00 to 20:00." },
    },
    served: {
      from: when("The first day asked about, or a moment."), to: when("The last day asked about, whole, or a moment."),
      hours: { type: "object", additionalProperties: false, required: ["from", "to"], properties: { from: { type: "string" }, to: { type: "string" } }, description: "The hours of each day asked about, by the device's clock. Absent, 08:00 to 20:00." },
      not_all: { const: true, description: "The answer may carry `not_all`." },
    },
    read: ({ from, to, hours }) => {
      // The last day counts whole, a moment not. A question about no days, or too many, would take "at no time" for an answer nobody looked up.
      const long = isDay(from) && isDay(to) ? Date.parse(to) - Date.parse(from) + DAY_MS : isTime(from) && isTime(to) ? Date.parse(to) - Date.parse(from) : 0;
      return long > 0 && long <= MOST_DAYS * DAY_MS ? { from: from as string, to: to as string, ...(isHours(hours) && { hours: { from: hours.from, to: hours.to } }), not_all: true } : undefined;
    },
  },
  // Two moments with their offsets, and as much again for clients that write milliseconds.
  size: MOST_SPANS * 90,
  mark: "free",
  given: {
    type: "object", additionalProperties: false, required: ["free"],
    properties: { free: { type: "array", maxItems: MOST_SPANS, items: { type: "object", additionalProperties: false, required: ["from", "to"], properties: { from: { type: "string", format: "date-time" }, to: { type: "string", format: "date-time" } } } },
      not_all: { const: true, description: "Some calendar on the device was not looked at, for whatever cause. Which one, and how many, is not said. Absent, the device said nothing of it." } },
    description: "For `free_times`: when the person is free in the days and hours the question asked about, each within one day, by the calendars they count as their own on that device. Empty: at no time. A run it was given to can't be exported (`not_exportable`), and nothing is learned from it.",
  },
  check: (given, asks) => unknownField(given, ["free", "not_all"]) ?? (given.not_all !== undefined && given.not_all !== true ? { field: "not_all", reason: "wrong_type" } : undefined)
    ?? (given.free === undefined ? { field: "free", reason: "missing" } : !Array.isArray(given.free) ? { field: "free", reason: "wrong_type" } : asks.from !== undefined && given.free.length <= MOST_SPANS && given.free.every((one) => inside(one, asks)) ? undefined : { field: "free", reason: "not_allowed" }),
  line: ({ free, not_all }, { from, to, hours = HOURS }) => {
    const spans = (free as { from: string; to: string }[]).map((one) => `${one.from} to ${one.to}`);
    const all = `from ${from} to ${to}, looked at between ${hours.from} and ${hours.to}: ${spans.join("; ") || "at no time"}`;
    // Not said is not "all were": there it stays "may".
    return not_all === true
      ? `when they are free by the calendars they count as their own, ${all}. Not every calendar on the phone was looked at${spans.length ? ", so the person may be busy at these times" : ""}.`
      : `when they are free by the calendars they count as their own (others may not have been looked at), ${all}`;
  },
  // When somebody is busy or away is as private as where they are.
  stays: "when a person is free",
};

/** A day and an hour without an offset, by the clock of the person's device, to the second; undefined: it is none. */
const clockTime = (value: unknown): string | undefined => {
  const full = typeof value === "string" && value.length === 16 ? `${value}:00` : value;
  return typeof full === "string" && full.length === 19 && isTime(`${full}Z`) ? full : undefined;
};

export type EntryAsks = { title?: string; start?: string; end?: string; place?: string; all_day?: true };
const MOST = 200;
/** It stands on the person's card as one line, without the signs nobody sees, as the question's words do. Undefined: it is no such line. */
const oneLine = (value: unknown): string | undefined => {
  if (typeof value !== "string" || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return undefined;
  const line = value.replace(invisible, "");
  return line.trim() !== "" && line.length <= MOST ? line : undefined;
};

export const calendar_entry: DeviceKindSpec<EntryAsks> = {
  tool: "calendar_entry proposes one entry for their calendar: set title, start and end, and place if there is one. They see it, may change it, and add it themselves; you learn that it was added, not what they changed. "
    + "Use it once a time is settled, never to ask whether a time suits them. "
    + "If they named the day without its date, like tomorrow or Friday, put the weekday and the date into your question, like \"Thursday, 31 December\": they read that before the entry. "
    + "Write start and end as the person's own clock shows them, without an offset: 12:30 is T12:30:00, also when you have the time from their free times. Give an offset only for a time you know in another zone; never guess theirs.",
  asks: {
    needs: `calendar_entry needs a title of one line, ${MOST} characters at most, and start and end by the person's own clock, like 2027-01-04T12:30:00, or both with an offset for a time in another zone, the end not before the start; with all_day two days.`,
    tool: {
      title: when("With wants calendar_entry: the entry's title, one line."),
      start: when("With wants calendar_entry: its start by the person's own clock, without an offset, like 2027-01-04T12:30:00; with one, like 2027-01-04T15:00:00+01:00, only for a time you know in another zone; a day like 2027-01-04 with all_day."), end: when("With wants calendar_entry: its end, written as start is; with all_day the last day."),
      place: when("With wants calendar_entry: where, one line."), all_day: { type: "boolean", description: "With wants calendar_entry: whole days." },
    },
    served: {
      title: when("The proposed entry's title."), start: when("Its start: without an offset by the clock of the person's device, never UTC; with one a moment; a day where `all_day`."), end: when("Its end, written as `start` is; where `all_day` the last day."),
      place: when("Where it is."), all_day: { const: true, description: "Whole days." },
    },
    read: ({ title, start, end, place, all_day }, redact) => {
      const from = clockTime(start), to = clockTime(end);
      const good = all_day === true ? isDay(start) && isDay(end) && start <= end : from && to ? from <= to : isTime(start) && isTime(end) && Date.parse(start) <= Date.parse(end);
      // As with a choice's label: a covered title would be another entry, so there is none to add; a covered place is left out.
      const whole = (value: unknown) => { const line = oneLine(value); return line !== undefined && redact(line) === line ? line : undefined; };
      const name = whole(title), where = whole(place);
      return good && name !== undefined ? { title: name, start: from ?? (start as string), end: to ?? (end as string), ...(where !== undefined && { place: where }), ...(all_day === true && { all_day }) } : undefined;
    },
  },
  whole: true,
  mark: "added",
  given: {
    type: "object", additionalProperties: false, required: ["added"], properties: { added: { const: true } },
    description: "For `calendar_entry`: the person says they added the entry. What stands in their calendar isn't told, and they may have changed it.",
  },
  check: (given, asks) => unknownField(given, ["added"]) ?? (asks.title === undefined ? { field: "", reason: "not_allowed" } : undefined) ?? (given.added === undefined ? { field: "added", reason: "missing" } : given.added !== true ? { field: "added", reason: "wrong_type" } : undefined),
  line: (_, { title }) => `you proposed "${title}" and they say they added it to their calendar. They may have changed its day, hour or place first, and what stands there now isn't known: say that they added it, not when or where it stands`,
};
