import assert from "node:assert/strict";
import { test } from "node:test";
import "../dist/wake-label.js";
import { CALL_REFUSED, timelineOf } from "../dist/timeline/index.js";
import { rowOutput } from "../dist/share-context.js";
import { assistant, call, result } from "./timeline-lib-support.mjs";

const at = "2026-02-01T03:00:00Z";
const entry = { id: "new", next_at: at, reason: "Check the export" };
const answer = (wake = entry) => ({ set: "new", wakes: [{ ...entry, id: "old", reason: "Earlier" }, wake] });

function render(body, options = {}, { tool = "wake", action = "set", extra } = {}) {
  const rows = timelineOf([
    assistant([call("c", tool, { action })]),
    result("c", tool, JSON.stringify(body), 1, extra),
  ], options);
  assert.ok(rows.every((row) => row.kind === "tool_result" || !("wake" in row)));
  return rows.find((row) => row.kind === "tool_result");
}

test("a wake keeps the selected reason whole beyond the preview", () => {
  const why = "a".repeat(1000);
  const row = render(answer({ ...entry, reason: why }));
  assert.equal(row.summary, "Set a wake for later: ok");
  assert.ok(row.tool_result_preview.length < why.length);
  assert.deepEqual(row.wake, { why, at });
});

test("a wire name resolves to wake and a pull request has no time", () => {
  const tool = "mcp__agentrun__wake";
  const pull_request = { repository: "owner/name", number: 12 };
  const row = render(answer({ ...entry, next_at: null, pull_request }), { catalog: new Map([[tool, "wake"]]) }, { tool });
  assert.deepEqual(row.wake, { why: entry.reason, at: null, pull_request });
});

test("the reason comes from the redacted answer", () => {
  const row = render(answer(), { redact: (text) => text.replace("export", "[redacted]") });
  assert.deepEqual(row.wake, { why: "Check the [redacted]", at });
});

for (const preview of [null, "[redacted]"]) {
  test(`no wake when the preview is ${preview}`, () => {
    const row = render(answer(), { redact: () => preview ?? "" });
    assert.equal(row.tool_result_preview, preview);
    assert.ok(!("wake" in row));
  });
}

test("list, remove, refusal, failure, other tools and unreadable answers carry no wake", () => {
  for (const row of [
    render({ wakes: [entry] }, {}, { action: "list" }),
    render({ removed: "old", wakes: [entry] }, {}, { action: "remove" }),
    render(answer(), {}, { extra: { isError: true, details: { [CALL_REFUSED]: true } } }),
    render(answer(), {}, { extra: { isError: true } }),
    render(answer(), {}, { tool: "read" }),
    render({ set: "missing", wakes: [entry] }),
    render(answer({ ...entry, reason: 3 })),
    render(answer(), { redact: () => "{" }),
  ]) assert.ok(!("wake" in row));
});

test("shared wake details take the result's call context", () => {
  const row = { ...render(answer()), wake: { why: entry.reason, at } };
  assert.ok(rowOutput(row, new Map([["c", {}]])).fields.includes("wake"));
});

test("a result recorded before its call takes the call's name", () => {
  const rows = timelineOf([
    result("early", "tool", JSON.stringify(answer())),
    assistant([call("early", "wake", { action: "set" })]),
  ]);
  assert.deepEqual(rows.find((row) => row.kind === "tool_result").wake, { why: entry.reason, at });
});
