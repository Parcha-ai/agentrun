// A cron line the schedule refuses is said in this server's words: the field that does not read, as the request gave it,
// and what that field takes. The cron library's own message names its class ("CronPattern:") and counts some fields from
// 0 ("day: 31" for a 32), so beside a field it is shown only when every number the field gives is in range, and it is the
// evidence wherever these words name no cause.
import assert from "node:assert/strict";
import test from "node:test";
import { Cron } from "croner";
import { CRON_FIELDS, cronRefused, schedule } from "../dist/trigger-schedule.js";

/** What each field takes beside its range, as the refusal says it. */
const TAKES = Object.fromEntries(CRON_FIELDS.map(([name, , , [list, range, step]]) => [name, `a list (${list}), a range (${range}) or a step (${step})`]));

/** The one issue `parse` gives for `cron`. */
function refusal(cron) {
  const said = [];
  const parsed = schedule.parse({ kind: "schedule", cron }, Date.now(), (field, reason, message) => said.push({ field, reason, message }), []);
  assert.equal(parsed, undefined, `${cron}: refused`);
  assert.equal(said.length, 1, JSON.stringify(said));
  return said[0];
}

test("a cron line whose field gives a number out of range names the field as given and what it takes, never the library's words", () => {
  const cases = [
    ["61 9 * * 1", `cron's minute field, "61", does not read: it takes 0 to 59, ${TAKES.minute}`],
    ["0 25 * * *", `cron's hour field, "25", does not read: it takes 0 to 23, ${TAKES.hour}`],
    ["0 9 32 * *", `cron's day-of-month field, "32", does not read: it takes 1 to 31, L (the last day) or nW (the weekday nearest day n), ${TAKES["day-of-month"]}`],
    ["0 9 * 13 *", `cron's month field, "13", does not read: it takes 1 to 12 or JAN to DEC, ${TAKES.month}`],
    ["0 0 * * 1,15", `cron's day-of-week field, "1,15", does not read: it takes 0 to 7 (0 and 7 are Sunday) or SUN to SAT, n#k (its kth in the month: k 1 to 5, or L for its last) or nL (its last), ${TAKES["day-of-week"]}`],
  ];
  for (const [cron, message] of cases) {
    const said = refusal(cron);
    assert.deepEqual(said, { field: "cron", reason: "invalid", message }, cron);
    assert.doesNotMatch(said.message, /CronPattern|dayOfWeek|configuration entry/, cron);
  }
});

test("a cron line whose field gives only values in range keeps the library's reason beside the field as evidence", () => {
  // A reversed range, an empty list entry, an nth weekday or a step croner refuses, a name croner does not know: the
  // field's range text alone would not say why. A step and a #k are not values, so a large one keeps the reason too.
  const cases = [
    ["0 0 */0 * *", "day-of-month", "*/0", /illegal stepping: 0/],
    ["0 5/30 * * *", "hour", "5/30", /numeric prefix/],
    ["0 0 1/40 * *", "day-of-month", "1/40", /numeric prefix/],
    ["0 0 1-31/0 * *", "day-of-month", "1-31/0", /illegal stepping: 0/],
    ["0 0 * */15 *", "month", "*/15", /steps cannot be greater/],
    ["0 9 * * 7-1", "day-of-week", "7-1", /From value is larger than to value/],
    ["1,2,,3 * * * *", "minute", "1,2,,3", /is empty/],
    ["0 0 * * 5#6", "day-of-week", "5#6", /nth weekday out of range/],
    ["*/0 * * * *", "minute", "*/0", /illegal stepping/],
    ["0 0 1W-15W * *", "day-of-month", "1W-15W", /W is not allowed in a range/],
    ["0 9 * * MON-FOO", "day-of-week", "MON-FOO", /illegal characters/],
  ];
  for (const [cron, name, field, reason] of cases) {
    const { message } = refusal(cron);
    assert.ok(message.startsWith(`cron's ${name} field, ${JSON.stringify(field)}, does not read: it takes `), message);
    assert.ok(message.includes(`${TAKES[name]} (the cron library: `), message);
    assert.match(message, reason, cron);
    // croner's own numbering of the line's entries counts a seconds field and shows names as numbers.
    assert.doesNotMatch(message, /configuration entry/, cron);
  }
});

test("a stored cron line that does not read is a problem in the same words", () => {
  assert.equal(schedule.problem({ kind: "schedule", cron: "61 9 * * 1", timezone: "UTC" }), `the cron line's minute field, "61", does not read: it takes 0 to 59, ${TAKES.minute}`);
  assert.equal(schedule.problem({ kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" }), undefined);
});

test("a stored cron line of other than five fields is refused for its count, never for a field", () => {
  // A row no request checked: a hand edit, or one written before the count was checked.
  assert.equal(schedule.problem({ kind: "schedule", cron: "0 9 * *", timezone: "UTC" }), "the cron line's 4 fields do not read: a cron line is five fields, minute hour day-of-month month day-of-week");
  assert.equal(schedule.problem({ kind: "schedule", cron: "0 0 9 * * *", timezone: "UTC" }), "the cron line's 6 fields do not read: a cron line is five fields, minute hour day-of-month month day-of-week");
});

test("an empty stored line is missing its fields, not a field short", () => {
  for (const cron of ["", "   "]) {
    assert.equal(schedule.problem({ kind: "schedule", cron, timezone: "UTC" }), "the cron line's fields are missing: a cron line is five fields, minute hour day-of-month month day-of-week", JSON.stringify(cron));
  }
});

test("a zone the cron library cannot use is said as the zone, never as fields that do not read together", () => {
  // croner throws for a zone only when asked for a time; this server's zone check runs first, so this is the ICU case.
  const said = cronRefused("0 9 * * 1", "Not/AZone", new Error("CronDate: a zone it cannot use"));
  assert.equal(said.on, "timezone");
  assert.match(said.says, /^"Not\/AZone" does not read in the cron library \(the cron library: .+\)$/);
});

test("the nth-weekday forms the day-of-week refusal names read", () => {
  for (const cron of ["0 0 * * 5#2", "0 0 * * 5#L", "0 0 * * 5L"]) assert.equal(schedule.parse({ kind: "schedule", cron }, Date.now(), () => assert.fail(cron), [])?.cron, cron);
});

test("every example a refusal gives reads in its own field", () => {
  for (const [i, [name, , , examples]] of CRON_FIELDS.entries()) {
    for (const example of examples) {
      const line = CRON_FIELDS.map((_, j) => (j === i ? example : "*")).join(" ");
      assert.doesNotThrow(() => new Cron(line, { timezone: "UTC", mode: "5-part" }), `${name}: ${example}`);
    }
  }
});

test("a line these words name no cause for keeps the cron library's message as its evidence", () => {
  // Every field reads alone, so no field is blamed: what croner said is the only record of why the line was refused.
  const said = cronRefused("0 9 * * 1", "UTC", new Error("CronPattern: a rule across two fields")).says;
  assert.equal(said, "fields do not read together: minute hour day-of-month month day-of-week (the cron library: CronPattern: a rule across two fields)");
});
