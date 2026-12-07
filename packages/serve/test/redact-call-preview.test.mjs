import assert from "node:assert/strict";
import { test } from "node:test";
import { redactedCall } from "../dist/key-refusal.js";

test("a bounded call keeps a preview after redacting a property name", () => {
  const result = JSON.stringify({ "report-category": "daily", note: "Report complete. ".repeat(800) });
  const preview = redactedCall(result, ["report-category"], 200);
  assert.match(preview, /^\{"\[redacted\]":"daily","note":"Report complete\./);
  assert.ok(!preview.includes("report-category"));
});

test("a bounded call keeps a preview after redacting a name in a later piece", () => {
  const result = JSON.stringify({
    description: "Report complete. ".repeat(530),
    "report-category": "daily",
    note: "Follow-up. ".repeat(900),
  });
  const preview = redactedCall(result, ["report-category"], 9000);
  assert.ok(preview.includes('"[redacted]":"daily"'));
  assert.ok(!preview.includes("report-category"));
});

test("a bounded call checks a property name after the displayed piece", () => {
  const result = JSON.stringify({ note: "entry ".repeat(1365), "closing-category": "daily" });
  assert.equal(redactedCall(result, ["closing-category"], 200), "[redacted]");
});

test("a bounded call checks later names when it has already redacted a name", () => {
  const result = JSON.stringify({
    "report-category": "daily",
    note: "entry ".repeat(1365),
    "closing-category": "weekly",
  });
  assert.equal(redactedCall(result, ["report-category", "closing-category"], 200), "[redacted]");
});
