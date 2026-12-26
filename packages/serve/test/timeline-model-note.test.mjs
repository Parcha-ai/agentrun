// What the server told a run's model about its computer (where it reaches, where the run's files are) says so on its row
// (`phase`: model_note), so a client can leave it out of a person's conversation without reading its words. The server's
// other rows of the same shape are for a person too, and never say it: a replaced computer, a folder's sync that did not
// finish, the cap's wrap-up, a note written before the marks were.
import assert from "node:assert/strict";
import { test } from "node:test";
import { timelineOf, timelineReducer } from "../dist/timeline/index.js";
import { custom, user } from "./timeline-lib-support.mjs";

const REACH = "This sandbox is configured for no internet access.";
const FILES = "The run's files are not on this desktop.";
const REPLACED = "Your computer was replaced; what was on it is gone.";
const SYNC = "The folder's last sync did not finish; writes since the one before may be missing.";
const note = (words, more = {}) => custom("agentrun.computer_note", { words, ...more });

const entries = () => [
  user("Look."),
  note(REPLACED),
  note(REACH, { reach: true }),
  note(FILES, { files: true }),
  note("Marked otherwise.", { reach: "yes", files: false }),
  custom("agentrun.cap_wrapup", { words: "Finish now.", leftUsd: 0.1, capUsd: 1, reach: true }),
  custom("agentrun.folder_sync_failed", { words: SYNC, code: "timeout", timed_out: true, files: true }),
];

for (const [read, rowsOf] of [
  ["settled", () => timelineOf(entries())],
  ["live", () => {
    const reducer = timelineReducer({});
    reducer.apply(entries().map((entry) => ({ type: "entry_appended", entry })));
    return reducer.rows();
  }],
]) test(`the reach note's and the files note's rows say model_note and keep their words; no other server's row says it: ${read}`, () => {
  const rows = rowsOf().filter((row) => row.origin === "server");
  assert.deepEqual(rows.map((row) => [row.kind, row.phase, row.text, row.summary === `AgentRun: ${row.text}`, row.id.endsWith(":note")]), [
    ["phase", undefined, REPLACED, true, true],
    ["phase", "model_note", REACH, true, true],
    ["phase", "model_note", FILES, true, true],
    ["phase", undefined, "Marked otherwise.", true, true],
    ["phase", undefined, "Finish now.", true, true],
    ["phase", undefined, SYNC, true, true],
  ]);
});
