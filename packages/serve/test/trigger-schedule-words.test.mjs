// A cron line the schedule refuses is said in this server's words: the field that does not read, as the request gave it,
// and what that field takes. The cron library's own message names its class ("CronPattern:") and counts some fields from
// 0 ("day: 31" for a 32), so it is never shown.
import assert from "node:assert/strict";
import test from "node:test";
import { schedule } from "../dist/trigger-schedule.js";

const TAKES = "a list (1,15), a range (1-5) or a step (*/15)";

/** The one issue `parse` gives for `cron`. */
function refusal(cron) {
  const said = [];
  const parsed = schedule.parse({ kind: "schedule", cron }, Date.now(), (field, reason, message) => said.push({ field, reason, message }), []);
  assert.equal(parsed, undefined, `${cron}: refused`);
  assert.equal(said.length, 1, JSON.stringify(said));
  return said[0];
}

test("a cron line that does not read names its field as given and what it takes, never the library's words", () => {
  const cases = [
    ["61 9 * * 1", `cron's minute field, "61", does not read: it takes 0 to 59, ${TAKES}`],
    ["0 25 * * *", `cron's hour field, "25", does not read: it takes 0 to 23, ${TAKES}`],
    ["0 9 32 * *", `cron's day-of-month field, "32", does not read: it takes 1 to 31, ${TAKES}`],
    ["0 9 * 13 *", `cron's month field, "13", does not read: it takes 1 to 12 or JAN to DEC, ${TAKES}`],
    ["0 9 * * MON-FOO", `cron's day-of-week field, "MON-FOO", does not read: it takes 0 to 7 (0 and 7 are Sunday) or SUN to SAT, ${TAKES}`],
    ["*/0 * * * *", `cron's minute field, "*/0", does not read: it takes 0 to 59, ${TAKES}`],
  ];
  for (const [cron, message] of cases) {
    const said = refusal(cron);
    assert.deepEqual(said, { field: "cron", reason: "invalid", message }, cron);
    assert.doesNotMatch(said.message, /CronPattern|dayOfWeek|configuration entry/, cron);
  }
});

test("a stored cron line that does not read is a problem in the same words", () => {
  assert.equal(schedule.problem({ kind: "schedule", cron: "61 9 * * 1", timezone: "UTC" }), `the cron line's minute field, "61", does not read: it takes 0 to 59, ${TAKES}`);
  assert.equal(schedule.problem({ kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" }), undefined);
});
