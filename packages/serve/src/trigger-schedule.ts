// The schedule: a trigger source on a clock. A cron line in an IANA zone, one time, or every N seconds on a grid. The
// engine (triggers.ts) reads its times through `clock`, and keeps the catch-up of missed times its own.
import { Cron } from "croner";
import { closedSchema, instantOf, type ObjectSchema, second, type Source, type TriggerAdapter, unknownSourceFields, validZone } from "./trigger-adapter.js";

/** The shortest every_s, and so the most often a schedule fires: a cron line has no seconds field. */
export const MIN_EVERY_S = 60;
/** The longest every_s: a year and a day. */
export const MAX_EVERY_S = 366 * 86_400;

type Schedule = { kind: "schedule"; cron: string; timezone: string } | { kind: "schedule"; at: string } | { kind: "schedule"; every_s: number; start_at: string };
const DATE_TIME = { type: "string", format: "date-time" };
const cronOf = (source: { cron: string; timezone: string }) => new Cron(source.cron, { timezone: source.timezone, mode: "5-part" });

/** A cron line's five fields, in order: each one's name, the values it takes, what it takes in words, and a list, a
 *  range and a step that croner reads in that field (croner refuses a step larger than its field in any field: a step
 *  of 15 reads in minute, not in month). */
export const CRON_FIELDS = [
  ["minute", [0, 59], "0 to 59", ["0,30", "0-29", "*/15"]],
  ["hour", [0, 23], "0 to 23", ["9,17", "9-17", "*/2"]],
  ["day-of-month", [1, 31], "1 to 31, L (the last day) or nW (the weekday nearest day n)", ["1,15", "1-15", "*/2"]],
  ["month", [1, 12], "1 to 12 or JAN to DEC", ["1,7", "1-6", "*/3"]],
  ["day-of-week", [0, 7], "0 to 7 (0 and 7 are Sunday) or SUN to SAT, n#k (its kth in the month: k 1 to 5, or L for its last) or nL (its last)", ["1,5", "1-5", "*/2"]],
] as const;

/** croner's message as evidence: without its own numbering of the line's entries (`configuration entry 5 (1-FOO)`),
 *  which counts a seconds field and shows names rewritten to numbers. */
const said = (error: unknown) => `(the cron library: ${(error instanceof Error ? error.message : String(error)).replace(/configuration entry \S+ \([^)]*\) ?/, "")})`;

/** What croner says when it refuses `cron` in `timezone`, asked for a time after `at`, or undefined when it reads: a
 *  zone it cannot use throws only when it is asked for a time. */
function refusal(cron: string, timezone: string, at: number): unknown {
  try {
    cronOf({ cron, timezone }).nextRun(new Date(at));
    return undefined;
  } catch (error) {
    return error ?? "refused";
  }
}

/** The numbers a cron field gives as values (single values and the ends of ranges), not its steps (`/n`) or its nth
 *  weekdays (`#k`). */
const values = (field: string) => field.split(",").flatMap((entry) => entry.split("/")[0].split("#")[0].match(/\d+/g) ?? []).map(Number);

/** Why `line`, a cron line croner refused with `error` when asked for a time after `at`, does not read, in this server's
 *  words, and the field it is said on. No fields, or a count other than five; a zone croner cannot use (on `timezone`,
 *  said after the zone's name); else the first field croner refuses with every other field `*`, as the line gave it,
 *  and what that field takes. croner stays the judge of what reads. Its message counts some values from 0, so beside a
 *  blamed field it is shown only when every value the field gives is in range (a reversed range, an empty list entry,
 *  a step or an nth weekday croner refuses), and it is the evidence wherever these words name no cause. */
export function cronRefused(line: string, timezone: string, error: unknown, at = 0): { on: "cron" | "timezone"; says: string } {
  const cron = (says: string) => ({ on: "cron" as const, says });
  const fields = line.trim() === "" ? [] : line.trim().split(/\s+/);
  const five = "a cron line is five fields, minute hour day-of-month month day-of-week";
  if (fields.length === 0) return cron(`fields are missing: ${five}`);
  if (fields.length !== 5) return cron(`${fields.length} ${fields.length === 1 ? "field does" : "fields do"} not read: ${five}`);
  const zone = refusal("* * * * *", timezone, at);
  if (zone !== undefined) return { on: "timezone", says: `${JSON.stringify(timezone)} does not read in the cron library ${said(zone)}` };
  for (const [i, [name, [low, high], takes, [list, range, step]]] of CRON_FIELDS.entries()) {
    const why = refusal(CRON_FIELDS.map((_, j) => (j === i ? fields[i] : "*")).join(" "), timezone, at);
    if (why === undefined) continue;
    const inRange = values(fields[i]).every((n) => n >= low && n <= high);
    return cron(`${name} field, ${JSON.stringify(fields[i])}, does not read: it takes ${takes}, a list (${list}), a range (${range}) or a step (${step})${inRange ? ` ${said(why)}` : ""}`);
  }
  return cron(`fields do not read together: minute hour day-of-month month day-of-week ${said(error)}`);
}

/** `cron`: the source's Cron, made once by a caller that asks for many times. */
function nextOf(source: Schedule, after: number, cron?: Cron): number | null {
  if ("cron" in source) return (cron ?? cronOf(source)).nextRun(new Date(after))?.getTime() ?? null;
  if ("at" in source) return Date.parse(source.at) > after ? Date.parse(source.at) : null;
  const start = Date.parse(source.start_at);
  const step = source.every_s * 1000;
  return start > after ? start : start + (Math.floor((after - start) / step) + 1) * step;
}

/** The source's latest nominal time at or before `now`, given one that is (`first`), found without walking to it: an
 *  interval's on its grid, a cron line's by croner's search back from a second past now (previousRuns is exclusive and
 *  to the second), which yields the times nextRun does, across clock changes too. */
function latestBy(source: Schedule, first: number, now: number, cron?: Cron): number {
  if ("at" in source) return first;
  if ("every_s" in source) return first + Math.floor((now - first) / (source.every_s * 1000)) * source.every_s * 1000;
  const at = (cron ?? cronOf(source)).previousRuns(1, new Date(Math.floor(now / 1000) * 1000 + 1000))[0]?.getTime();
  return at !== undefined && at >= first && at <= now ? at : first;
}

/** The schedule's shapes as a write gives them. */
const SCHEMAS: ObjectSchema[] = [
  closedSchema({ kind: { const: "schedule" }, cron: { type: "string", description: "Five fields, minute hour day-of-month month day-of-week, as cron reads them (croner): at most once a minute. A time a clock change repeats fires once, at its first pass; one it skips fires at the first time after the gap." } }, { timezone: { type: "string", default: "UTC", description: "The IANA zone the cron line is read in." } }),
  closedSchema({ kind: { const: "schedule" }, at: { ...DATE_TIME, description: "Once, at this time (to the second, in the future); the trigger turns itself off after." } }),
  closedSchema({ kind: { const: "schedule" }, every_s: { type: "integer", minimum: MIN_EVERY_S, maximum: MAX_EVERY_S, description: "Every this many seconds, on the grid from start_at." } }, { start_at: { ...DATE_TIME, description: "The grid's origin, to the second: the first firing is at it when it is ahead, else at the first point of the grid after now. Default the time the trigger was made." } }),
];

export const schedule: TriggerAdapter = {
  id: "schedule",
  label: "schedule",
  delivery: "clock",
  owner: true,
  // Its runs repeat one job (a weekly digest): each is handed its trigger's last completed result, to leave out what
  // that one reported.
  previousResult: true,
  describe: '{kind: "schedule", cron, timezone}, {kind: "schedule", at}, {kind: "schedule", every_s, start_at?}',
  fires: `a cron line in a zone, one time, every N seconds (${MIN_EVERY_S} or more)`,
  schemas: SCHEMAS,
  // The zone and the start are filled in when a write leaves them out: every field is sent.
  sent: SCHEMAS.map((schema) => ({ ...schema, required: Object.keys(schema.properties) })),
  parse(value, now, bad, issues) {
    const forms = ["cron", "at", "every_s"].filter((field) => value[field] !== undefined);
    if (forms.length !== 1) return bad("", "invalid", "a schedule names exactly one of cron, at and every_s"), undefined;
    if (value.cron !== undefined) {
      issues.push(...unknownSourceFields(value, ["kind", "cron", "timezone"]));
      const timezone = value.timezone ?? "UTC";
      if (typeof timezone !== "string" || !validZone(timezone)) return bad("timezone", "invalid", "timezone is an IANA zone, such as America/Los_Angeles (default UTC)"), undefined;
      if (typeof value.cron !== "string" || value.cron.trim().split(/\s+/).length !== 5) return bad("cron", "invalid", "cron is five fields, minute hour day-of-month month day-of-week: a schedule fires at most once a minute"), undefined;
      const source = { kind: "schedule" as const, cron: value.cron.trim(), timezone };
      try {
        const next = nextOf(source, now);
        if (next === null || !Number.isFinite(next) || Math.abs(next) > 8.64e15) return bad("cron", "invalid", "cron never fires"), undefined;
      } catch (error) {
        const why = cronRefused(source.cron, timezone, error, now);
        return bad(why.on, "invalid", why.on === "timezone" ? `timezone ${why.says}` : `cron's ${why.says}`), undefined;
      }
      return source;
    }
    if (value.at !== undefined) {
      issues.push(...unknownSourceFields(value, ["kind", "at"]));
      const given = instantOf(value.at);
      if (given === undefined) return bad("at", "invalid", "at is an RFC 3339 date-time with its offset"), undefined;
      const at = Math.floor(given / 1000) * 1000;
      // In words a person reads, on the field (the console's time field; an SDK user's error), never the raw field name.
      if (at <= now) return bad("at", "invalid", `Pick a time in the future: ${second(at)} has already passed.`), undefined;
      return { kind: "schedule", at: second(at) };
    }
    issues.push(...unknownSourceFields(value, ["kind", "every_s", "start_at"]));
    if (!Number.isSafeInteger(value.every_s) || (value.every_s as number) < MIN_EVERY_S || (value.every_s as number) > MAX_EVERY_S) return bad("every_s", "invalid", `every_s is a whole number of seconds, ${MIN_EVERY_S} to ${MAX_EVERY_S}`), undefined;
    const given = value.start_at === undefined ? now : instantOf(value.start_at);
    if (given === undefined) return bad("start_at", "invalid", "start_at is an RFC 3339 date-time with its offset"), undefined;
    // The grid's origin, to the second (down, so one made now first fires an interval from now): the first firing is at
    // it when it is ahead, else one step after it.
    const start = Math.floor(given / 1000) * 1000;
    return { kind: "schedule", every_s: value.every_s as number, start_at: second(start) };
  },
  wellFormed: (source) => (typeof source.cron === "string" ? typeof source.timezone === "string" : source.at !== undefined ? instantOf(source.at) !== undefined : Number.isSafeInteger(source.every_s) && instantOf(source.start_at) !== undefined),
  zone: (source) => (typeof source.timezone === "string" ? source.timezone : "UTC"),
  clock(source: Source) {
    const s = source as unknown as Schedule;
    const cron = "cron" in s ? cronOf(s) : undefined;
    return { next: (after) => nextOf(s, after, cron), latest: (first, now) => latestBy(s, first, now, cron), ...("every_s" in s ? { step: s.every_s * 1000 } : {}) };
  },
  /** Its zone or its cron line, which this croner or this ICU refuses; or an every_s out of range, which no request sets (a
   *  hand edit of its row), so it never fires on a step of 0 or of years. */
  problem(source) {
    if (typeof source.every_s === "number" && (source.every_s < MIN_EVERY_S || source.every_s > MAX_EVERY_S)) return `every_s ${source.every_s} is not ${MIN_EVERY_S} to ${MAX_EVERY_S} seconds`;
    if (typeof source.cron !== "string" || typeof source.timezone !== "string") return undefined;
    if (!validZone(source.timezone)) return `the zone ${source.timezone} is not one this server knows`;
    try {
      cronOf({ cron: source.cron, timezone: source.timezone }).nextRun(new Date(0));
      return undefined;
    } catch (error) {
      const why = cronRefused(source.cron, source.timezone, error, 0);
      return why.on === "timezone" ? `the zone ${why.says}` : `the cron line's ${why.says}`;
    }
  },
};
