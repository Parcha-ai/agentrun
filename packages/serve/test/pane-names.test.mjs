// EXPERIMENTAL (pane-names.ts): how many of an agent's panes may be live at once, as the operator sets it
// (AGENTRUN_PANES_PER_AGENT), and as a start holds it: above 1, each pane mounts a folder of its own name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PANE_NAME, paneFolderKeepMsOf, paneFoldersOn, paneMaxOf, panesPerAgentOf } from "../dist/pane-names.js";

const env = (value) => (value === undefined ? {} : { AGENTRUN_PANES_PER_AGENT: value });

test("AGENTRUN_PANES_PER_AGENT: unset or empty is 1, a whole number is itself, 0 or unlimited is no maximum, anything else stops the start naming it", () => {
  for (const [value, max] of [[undefined, 1], ["", 1], ["1", 1], ["4", 4], [" 12 ", 12], ["0", Infinity], ["unlimited", Infinity], ["Unlimited", Infinity]]) {
    assert.equal(panesPerAgentOf(env(value)), max, String(value));
  }
  for (const value of ["-1", "1.5", "two", "04", "1e3", "9999999"]) {
    assert.throws(() => panesPerAgentOf(env(value)), /AGENTRUN_PANES_PER_AGENT .* is not a whole number from 1, nor 0 or unlimited/, value);
  }
});

test("each pane name has a folder of its own only where the operator lets an agent have more than one live pane; the maximum is the operator's there, else 1", () => {
  for (const value of [undefined, "", "1"]) assert.equal(paneFoldersOn(env(value)), false, String(value));
  for (const value of ["2", "4", "unlimited", "0"]) assert.equal(paneFoldersOn(env(value)), true, value);
  assert.equal(paneMaxOf(env("4")), 4);
  assert.equal(paneMaxOf(env("unlimited")), Infinity);
  assert.equal(paneMaxOf(env(undefined)), 1, "unset, the default stays 1");
  assert.equal(paneMaxOf(env("4"), false), 1, "held at 1 where every pane mounts the agent's one folder");
});

test("AGENTRUN_PANE_FOLDER_DAYS: unset is 14 days, a whole number of days is itself, anything else stops the start naming it", () => {
  const days = (value) => paneFolderKeepMsOf(value === undefined ? {} : { AGENTRUN_PANE_FOLDER_DAYS: value });
  assert.equal(days(undefined), 14 * 86_400_000);
  assert.equal(days(""), 14 * 86_400_000);
  assert.equal(days("3"), 3 * 86_400_000);
  for (const value of ["0", "-1", "1.5", "two"]) assert.throws(() => days(value), /AGENTRUN_PANE_FOLDER_DAYS .* is not a whole number of days from 1/, value);
});

test("a pane name is one lowercase path segment, 1 to 32 characters", () => {
  for (const name of ["main", "feat-x", "a", "2nd", "x".repeat(32)]) assert.ok(PANE_NAME.test(name), name);
  for (const name of ["", "-x", "Main", "feat_x", "a/b", "..", "x".repeat(33), "feat x"]) assert.ok(!PANE_NAME.test(name), name);
});
