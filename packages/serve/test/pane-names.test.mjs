// EXPERIMENTAL (pane-names.ts): how many of an agent's panes may be live at once, as the operator sets it
// (AGENTRUN_PANES_PER_AGENT), and as a start holds it: 1 until each pane mounts a folder of its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NAMED_PANE_FOLDERS, PANE_NAME, paneMaxOf, panesPerAgentOf } from "../dist/pane-names.js";

const env = (value) => (value === undefined ? {} : { AGENTRUN_PANES_PER_AGENT: value });

test("AGENTRUN_PANES_PER_AGENT: unset or empty is 1, a whole number is itself, 0 or unlimited is no maximum, anything else stops the start naming it", () => {
  for (const [value, max] of [[undefined, 1], ["", 1], ["1", 1], ["4", 4], [" 12 ", 12], ["0", Infinity], ["unlimited", Infinity], ["Unlimited", Infinity]]) {
    assert.equal(panesPerAgentOf(env(value)), max, String(value));
  }
  for (const value of ["-1", "1.5", "two", "04", "1e3", "9999999"]) {
    assert.throws(() => panesPerAgentOf(env(value)), /AGENTRUN_PANES_PER_AGENT .* is not a whole number from 1, nor 0 or unlimited/, value);
  }
});

test("a start's maximum is the operator's only where each pane has its own folder; this build has none, so it is 1", () => {
  assert.equal(NAMED_PANE_FOLDERS, false, "every pane still mounts the agent's one workspace folder");
  for (const value of ["4", "unlimited", "0"]) assert.equal(paneMaxOf(env(value)), 1, value);
  assert.equal(paneMaxOf(env("4"), true), 4);
  assert.equal(paneMaxOf(env("unlimited"), true), Infinity);
  assert.equal(paneMaxOf(env(undefined), true), 1, "unset, the default stays 1");
});

test("a pane name is one lowercase path segment, 1 to 32 characters", () => {
  for (const name of ["main", "feat-x", "a", "2nd", "x".repeat(32)]) assert.ok(PANE_NAME.test(name), name);
  for (const name of ["", "-x", "Main", "feat_x", "a/b", "..", "x".repeat(33), "feat x"]) assert.ok(!PANE_NAME.test(name), name);
});
