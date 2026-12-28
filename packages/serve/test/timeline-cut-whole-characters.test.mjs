// A row's text cut to its length ends at a whole character. A character outside the basic plane (an emoji, say) is two
// UTF-16 units: a cut between them leaves half a character, which is no text, and which a strict UTF-8 writer refuses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPS, timelineOf } from "../dist/timeline/timeline.js";
import { cut, scrubbedCut } from "../dist/timeline/util.js";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";

const FACE = "\u{1F600}";

test("cut drops a character its limit would split, and keeps one that ends at the limit", () => {
  // The head is max - 3 units, then "...": 7 units here.
  assert.equal(cut(`${"a".repeat(6)}${FACE}${"b".repeat(9)}`, 10), `${"a".repeat(6)}...`, "split: dropped whole");
  assert.equal(cut(`${"a".repeat(5)}${FACE}${"b".repeat(9)}`, 10), `${"a".repeat(5)}${FACE}...`, "ends at the limit: kept");
  assert.equal(cut(`${"a".repeat(7)}${FACE}${"b".repeat(9)}`, 10), `${"a".repeat(7)}...`, "starts at the limit: not in it");
  assert.equal(cut(`${"a".repeat(8)}${FACE}`, 10), `${"a".repeat(8)}${FACE}`, "a text that fits is not cut");
  assert.equal(cut(`a${FACE}`, undefined), `a${FACE}`, "no limit: whole");
});

test("cut leaves whole characters at every limit, never longer than the limit", () => {
  const text = `a${FACE.repeat(20)}`;
  for (let max = 3; max <= text.length; max++) {
    const shown = cut(text, max);
    assert.ok(shown.isWellFormed(), `limit ${max}`);
    assert.ok(shown.length <= max, `limit ${max}: ${shown.length} units`);
    assert.equal(scrubbedCut(text, max), shown, `limit ${max}: the bounded scrub cuts there too`);
  }
});

test("a tool result's preview ends at a whole character", () => {
  const output = `${"a".repeat(CAPS.preview - 4)}${FACE}${"b".repeat(50)}`;
  const rows = timelineOf([user("Read it."), assistant([call("c1", "bash", { command: "cat notes.txt" })]), result("c1", "bash", output)], { settled: true });
  const row = rows.find((one) => one.kind === "tool_result");
  assert.equal(row.tool_result_preview, `${"a".repeat(CAPS.preview - 4)}...`);
});
