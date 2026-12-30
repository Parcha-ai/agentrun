import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusBadge } from "@/components/StatusBadge";
import { madeRun } from "./team.fixture";
import { stateWords } from "./runState";
import type { Run } from "./v2";

const run = (over: object) => madeRun("one", over as Partial<Run>);
const WAKE = { trigger_id: "t", why: "look again", at: "2099-01-01T09:00:00Z" };
const at = (over: object) => ({ status: "input_required", state: "waiting", pending: over });
// Every way a run can stand, and the word a person reads. A turn that ended is a rest, however it is told to programs.
const ROWS: [string, object, string, string | null][] = [
  ["its turn ended", { status: "completed", state: "idle" }, "Resting", null],
  ["its turn ended, a wake is set", { status: "completed", state: "idle", wake: WAKE }, "Resting", "look again"],
  ["a person stopped it", { status: "input_required", state: "idle", pending: { kind: "stopped" } }, "Resting", "Stopped by a person. A message goes on."],
  ["its lead stopped it", { status: "input_required", state: "idle", pending: { kind: "stopped", by_team: true } }, "Resting", "Stopped by its lead. A message goes on."],
  ["between its turns", { status: "working", state: "idle" }, "Resting", null],
  ["at work", { status: "working", state: "working" }, "Working", null],
  ["asks", at({ kind: "question", question: "Which?", asked_at: "2026-11-18T10:39:00Z" }), "Needs you", null],
  ["at its cap", at({ kind: "budget", cap_usd: 1, said: "x", at: "2026-11-18T10:39:00Z" }), "Needs you", null],
  ["its turn broke off", { status: "input_required", state: "idle", pending: { kind: "stopped", broke_off: true, message: "The model stopped answering." } }, "Needs you", "The model stopped answering."],
  ["it failed", { status: "failed", state: "idle", error: { code: "harness_error", message: "The model refused the key." } }, "Needs you", "The model refused the key."],
  ["it failed and says nothing", { status: "failed", state: "idle", error: null }, "Needs you", "It failed, and gave no reason."],
  ["to be reviewed", { status: "completed", state: "idle", review: { reason: "Two totals differ." } }, "Needs you", "Two totals differ."],
  // Nothing wakes a cancelled run, and one in line does not work yet: no other word is true of them.
  ["cancelled", { status: "cancelled", state: "idle" }, "Cancelled", null],
  ["in line", { status: "queued", state: "idle" }, "Queued", null],
];

describe("how a run stands, in a person's words", () => {
  it.each(ROWS)("%s", (_, over, word, why) => {
    const one = run({ pending: null, error: null, review: null, wake: null, ...over });
    expect(renderToStaticMarkup(<StatusBadge run={one} />).replace(/<[^>]+>/g, "")).toBe(word);
    if (why === null) expect(stateWords(one)).toBeNull();
    else expect(stateWords(one)).toContain(why);
  });
});
