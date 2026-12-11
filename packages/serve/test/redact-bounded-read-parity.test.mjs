import assert from "node:assert/strict";
import { test } from "node:test";
import { redactedCall, withheldWhole } from "../dist/key-refusal.js";
import { heldNeedles } from "../dist/redact/secrets.js";
import { holds, scanned } from "../dist/redact/match.js";

test("the property-name view counts nested names and skips values", () => {
  const report = JSON.stringify({ document: JSON.stringify({ "report-category": "completion-summary" }) });
  const name = heldNeedles(["report-category"]);
  const value = heldNeedles(["completion-summary"]);

  assert.equal(holds(report, name, { propertyNamesOnly: true }), true);
  assert.equal(holds(report, value), true);
  const before = scanned.chars;
  assert.equal(holds(report, value, { propertyNamesOnly: true }), false, "the property-name view leaves nested values out");
  assert.ok(scanned.chars > before, "the property-name pass records its scan work");
});

test("a bounded call result reads nested property names as the whole text does", () => {
  const first = "Kq7Vb2NxR4mT9wLp";
  const second = "Hs3Dj8Fz1Gc6Ya5E";
  const held = first + second;
  const inner = `{\\"${first}\\": ${"1".repeat(1000)}, \\"${second}\\": 1}`;
  const report = `${"log line ".repeat(870)}\n{"out": "${inner}"}`;

  assert.equal(withheldWhole(report, [held]), true);
  assert.equal(redactedCall(report, [held], 200), "[redacted]");
});

test("a bounded call result still shows ordinary nested JSON with short keys", () => {
  const body = JSON.stringify({ id: "r1", note: "Report complete. ".repeat(800), ok: true });
  const report = JSON.stringify({ data: body });

  assert.match(redactedCall(report, ["unrelated-sample-value"], 200), /Report complete/);
});

test("a bounded call result still shows its preview when a held name is wholly outside it", () => {
  const body = JSON.stringify({ note: "Report complete. ".repeat(800), "report-category": "daily" });
  const report = JSON.stringify({ data: body });

  assert.match(redactedCall(report, ["report-category"], 200), /Report complete/);
});
