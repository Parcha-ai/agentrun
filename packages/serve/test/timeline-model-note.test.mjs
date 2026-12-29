// What the server told a run's model about its computer (where it reaches, where the run's files are) says so on its row
// (`phase`: model_note), so a client can leave it out of a person's conversation without reading its words. The server's
// other rows of the same shape tell of something a person may need to know, and say what: a replaced computer, a folder's
// sync that did not finish, the cap's wrap-up, browsers let go; and a message it wrote to the agent says why.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MESSAGE_ORIGIN, PHASES, timelineOf, timelineReducer } from "../dist/timeline/index.js";
import { custom, user } from "./timeline-lib-support.mjs";

const REACH = "This sandbox is configured for no internet access.";
const FILES = "The run's files are not on this desktop.";
const REPLACED = "Your computer was replaced; what was on it is gone.";
const SYNC = "The folder's last sync did not finish; writes since the one before may be missing.";
const LANDED = "The files are saved now.";
const note = (words, more = {}) => custom("agentrun.computer_note", { words, ...more });

const entries = () => [
  user("Look."),
  note(REPLACED),
  note(REACH, { reach: true }),
  note(FILES, { files: true }),
  note("Marked otherwise.", { reach: "yes", files: false }),
  custom("agentrun.cap_wrapup", { words: "Finish now.", leftUsd: 0.1, capUsd: 1, reach: true }),
  custom("agentrun.cap_wrapup", { words: "Nothing has a price yet.", leftUsd: 1, capUsd: 1, nonePriced: true }),
  custom("agentrun.cap_wrapup", { words: "Few free requests are left.", freeLimit: "day" }),
  custom("agentrun.cap_wrapup", { words: "Marked by nothing." }),
  custom("agentrun.browsers_unheld", { words: "Released 1 browser.", released: ["b1"], failed: [], creating: [] }),
  custom("agentrun.browsers_unheld", { words: "Released 1 browser. Could not release 1 browser.", released: ["b1"], failed: ["b2: 500"], creating: [] }),
  custom("agentrun.browsers_unheld", { words: "Left 1 browser to its create.", released: [], failed: [], creating: ["c1"] }),
  custom("agentrun.folder_sync_failed", { words: SYNC, code: "timeout", timed_out: true, files: true }),
  custom("agentrun.folder_sync_landed", { words: LANDED, computer: "c1" }),
];

for (const [read, rowsOf] of [
  ["settled", () => timelineOf(entries())],
  ["live", () => {
    const reducer = timelineReducer({});
    reducer.apply(entries().map((entry) => ({ type: "entry_appended", entry })));
    return reducer.rows();
  }],
]) test(`each note's row says what it is and keeps its words; only one for the model alone says model_note: ${read}`, () => {
  const rows = rowsOf().filter((row) => row.origin === "server");
  assert.deepEqual(rows.map((row) => [row.kind, row.phase, row.text, row.summary === `AgentRun: ${row.text}`, row.id.endsWith(":note")]), [
    ["phase", "computer_replaced_note", REPLACED, true, true],
    ["phase", "model_note", REACH, true, true],
    ["phase", "model_note", FILES, true, true],
    ["phase", "computer_replaced_note", "Marked otherwise.", true, true],
    ["phase", "cap_near", "Finish now.", true, true],
    ["phase", "model_note", "Nothing has a price yet.", true, true],
    ["phase", "free_limit_near", "Few free requests are left.", true, true],
    ["phase", undefined, "Marked by nothing.", true, true],
    ["phase", "browsers_released", "Released 1 browser.", true, true],
    ["phase", "browsers_unreleased", "Released 1 browser. Could not release 1 browser.", true, true],
    ["phase", "browsers_unreleased", "Left 1 browser to its create.", true, true],
    ["phase", "folder_sync_failed", SYNC, true, true],
    ["phase", "folder_sync_landed", LANDED, true, true],
  ]);
});

test("a message the server wrote to the agent says why, and a person's never does", () => {
  const reasons = ["cap_raised", "approval", "handed_back", "output_retry", "continue", "output_continue", "background_ended"];
  const rows = timelineOf([
    user("Look."),
    ...reasons.flatMap((reason) => [custom(MESSAGE_ORIGIN, { origin: { kind: "server", reason }, text: `Because of ${reason}.` }), user(`Because of ${reason}.`)]),
    custom(MESSAGE_ORIGIN, { origin: { kind: "server", reason: "approval_declined", said: "Not that one." }, text: "The call was declined." }), user("The call was declined."),
  ]);
  assert.deepEqual(rows.filter((row) => row.origin === "server").map((row) => [row.phase, row.text]), [...reasons.map((reason) => [reason, `Because of ${reason}.`]), ["approval_declined", "The call was declined."]]);
  assert.ok(rows.filter((row) => row.kind === "user_message").every((row) => row.phase === undefined));
  assert.ok(reasons.every((reason) => PHASES.includes(reason)));
});
