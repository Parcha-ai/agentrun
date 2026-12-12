import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { otlpHeaderValues, otlpHeaderWork } from "../dist/secrets.js";
import { fingerprints } from "./fixtures/otel-header-parity.mjs";

const baseline = new URL("./fixtures/otel-header-parity.json", import.meta.url);

test("OTLP header and endpoint redaction agrees byte for byte with the previous reader", () => {
  assert.deepEqual(fingerprints(), JSON.parse(readFileSync(baseline, "utf8")));
});

function workFor(value) {
  const before = { ...otlpHeaderWork };
  otlpHeaderValues({ OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=${value}` }, false);
  return {
    forms: otlpHeaderWork.forms - before.forms,
    input: otlpHeaderWork.input - before.input,
    markers: otlpHeaderWork.markers - before.markers,
    query: otlpHeaderWork.query - before.query,
    userinfo: otlpHeaderWork.userinfo - before.userinfo,
  };
}

test("a URL with many @ keeps a bounded amount of userinfo", () => {
  const value = `https://${"a@".repeat(7_999)}a@relay.invalid`;
  const work = workFor(value);
  assert.ok(work.userinfo >= 15_999, "the whole user before the last @ was read");
  assert.ok(work.userinfo <= 2 * work.input + 4_096 * work.forms, `userinfo work was ${work.userinfo} on ${work.input} input units`);
});

for (const [name, value] of [
  ["nested URL starts", "a://".repeat(4_000)],
  ["nested URL queries", "a://h?token=a;b&".repeat(1_000)],
]) {
  test(`OTLP ${name} take at most two passes to find query and fragment markers`, () => {
    const work = workFor(value);
    assert.ok(work.input >= value.length);
    assert.ok(work.markers <= 2 * work.input, `marker work was ${work.markers} on ${work.input} input units`);
  });
}

test("OTLP nested URL queries parse only the first query and the remaining byte budget", () => {
  const value = "a://h?token=a;b&".repeat(1_000);
  const work = workFor(value);
  assert.ok(work.query > 0);
  assert.ok(work.query <= work.input + 4_096 * work.forms, `query work was ${work.query} on ${work.input} input units`);
});
