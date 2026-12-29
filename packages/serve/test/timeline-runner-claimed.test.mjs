// The phase row that names the runner a claim ran on says what it is (`phase`: runner_claimed), so a client can leave it
// out without reading its words. No other phase row says it, and the field never holds the runner's name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { timelineOf, timelineReducer } from "../dist/timeline/index.js";
import { runnerPolicy } from "../dist/sandbox-policy.js";
import { custom, user } from "./timeline-lib-support.mjs";

const at = Date.UTC(2026, 9, 15, 20, 15, 0);
const sandbox = { ...runnerPolicy("uid", "none", undefined, false), policy_version: "sandbox/1" };
const claim = (runner, more = {}) => custom("agentrun.phase", { summary: `Run by runner ${runner} (agentrun 1.0.0)`, runner, version: "1.0.0", at, ...more });
const step = (summary, more = {}) => custom("agentrun.phase", { summary, at, ...more });

// A run as the store holds it, one written before the field was added included: the field is read from the entry, never stored.
const entries = () => [
  claim("first-machine", { sandbox }),
  user("Go on."),
  step("Starting the computer"),
  step("Run isolation", { sandbox }),
  step("The model was overloaded", { turnError: true }),
  step("Run by runner made-up (agentrun 1.0.0)"),
  custom("pi.compaction", undefined, { model: [{ role: "user", content: "What was done." }] }),
  claim("second-machine"),
  custom("agentrun.run_resumed", { after: "runner_lost", runner: "first-machine", at }),
];

for (const [read, rowsOf] of [
  ["settled", () => timelineOf(entries())],
  ["live", () => {
    const reducer = timelineReducer({});
    reducer.apply(entries().map((entry) => ({ type: "entry_appended", entry })));
    return reducer.rows();
  }],
]) test(`each row naming a claim's runner says runner_claimed, with or without its sandbox record, and no other row does: ${read}`, () => {
  const rows = rowsOf();
  assert.equal(rows.filter((row) => row.kind === "phase").length, 8, JSON.stringify(rows.map((row) => [row.kind, row.summary])));
  assert.deepEqual(rows.filter((row) => "phase" in row).map((row) => [row.kind, row.phase, row.summary, row.sandbox?.surface]), [
    ["phase", "runner_claimed", "Run by runner first-machine (agentrun 1.0.0)", "runner"],
    ["phase", "runner_claimed", "Run by runner second-machine (agentrun 1.0.0)", undefined],
  ]);
});
