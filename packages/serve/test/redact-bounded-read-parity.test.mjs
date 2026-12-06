import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { redactedCall } from "../dist/key-refusal.js";
import { heldNeedles } from "../dist/learn/secrets.js";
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

test("a bounded call result follows the nested property-name check", async (t) => {
  const matcher = new URL("../dist/redact/match.js", import.meta.url).href;
  const isolated = new URL("../dist/key-refusal.js?property-name-check", import.meta.url).href;
  const stub = `data:text/javascript,${encodeURIComponent(`
    export * from ${JSON.stringify(matcher)};
    export const calls = [];
    export function holds(text, needles, options) {
      calls.push({ text, options });
      return options?.propertyNamesOnly === true;
    }
  `)}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      if (context.parentURL === isolated && resolved.url === matcher) return { url: stub, shortCircuit: true };
      return resolved;
    },
  });
  t.after(() => hooks.deregister());

  const { redactedCall: redact } = await import(isolated);
  const report = JSON.stringify({ data: JSON.stringify({ note: "Report complete. ".repeat(800) }) });

  assert.ok(redact(report, ["unrelated-sample-value"], 200) === "[redacted]", "the result follows the property-name check");
  const { calls } = await import(stub);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, report);
  const [[readTo, end]] = calls[0].options.cuts;
  assert.ok(readTo > 0 && readTo < end);
  assert.equal(end, report.length);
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
