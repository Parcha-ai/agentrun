// The rows about a run's computer coming up say what they are (`phase`), so a client can place them or leave them out
// without reading their words. One that says something was lost, or kept, says that, never that the computer is ready.
import assert from "node:assert/strict";
import { test } from "node:test";
import "../dist/workspace/index.js";
import { computerReadyTells } from "../dist/workspace/computer-deps.js";
import { timelineOf } from "../dist/timeline/index.js";
import { custom, user } from "./timeline-lib-support.mjs";

const at = Date.UTC(2026, 9, 15, 20, 15, 0);
const step = (summary, more = {}) => custom("agentrun.phase", { summary, at, ...more });

test("a step's row carries what the host said it tells, and nothing the host never says", () => {
  const rows = timelineOf([
    user("Go on."),
    step("Starting a sandbox from Example…", { tells: "computer_starting" }),
    step("The sandbox is ready: Linux (amd64), from Example.", { tells: "computer_ready" }),
    step("Starting a sandbox from Example…"),
    step("Something else", { tells: "runner_claimed" }),
    step("Something new", { tells: "made_up" }),
    step("The desktop is kept for 10 minutes while you decide.", { tells: "computer_held" }),
    step("The sandbox is ready: Linux (amd64), from Example. It's a new sandbox.", { tells: "computer_replaced" }),
  ]).filter((row) => row.kind === "phase");
  assert.deepEqual(rows.map((row) => row.phase), ["computer_starting", "computer_ready", undefined, undefined, undefined, "computer_held", "computer_replaced"]);
});

test("a computer that was kept or replaced one before it is not merely ready", () => {
  const said = { provider: "Example", kind: "sandbox", hello: { os: "linux", arch: "amd64" } };
  assert.equal(computerReadyTells(said), "computer_ready");
  assert.equal(computerReadyTells({ ...said, kept: true }), "computer_kept");
  assert.equal(computerReadyTells({ ...said, replaced: { kind: "sandbox" } }), "computer_replaced");
  assert.equal(computerReadyTells({ ...said, replaced: { kind: "sandbox", folderKept: true } }), "computer_replaced_folder_kept");
});
