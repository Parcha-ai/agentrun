// A default web tool (launch.defaultTools, its agent naming only "read") on a capped run is admitted per call on the run's
// ledger, as a named grant is: refused unsent past the cap, sent and booked at Parallel's price within it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { specFor } from "./runner-spec-support.mjs";
const { bookedIn } = await import("../dist/paid-calls.js");
const { paidBookings, toolLedger } = await import("./support.mjs");
const { CANARY } = await import("./fixtures/faux-parallel.mjs");
const FAUX = new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname;
const CALLS_ENV = "AGENTRUN_TEST_FAUX_PARALLEL_CALLS";
const env = () => ({ AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_PARALLEL: FAUX, PARALLEL_API_KEY: CANARY });
const sent = (file, path) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.path === path);
function callLog(t) {
  const file = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "web-default-cap-")), "calls.ndjson");
  writeFileSync(file, ""); const before = process.env[CALLS_ENV]; process.env[CALLS_ENV] = file;
  t.after(() => { if (before === undefined) delete process.env[CALLS_ENV]; else process.env[CALLS_ENV] = before; rmSync(file, { force: true }); });
  return file;
}
const specDefault = (t) => specFor(t, { body: { tools: ["read"] }, launch: { defaultTools: ["web_fetch", "web_search"], plane: { web_fetch: "parallel", web_search: "parallel" } }, env: env() });
async function run(t, cap, tool, args, path) {
  const { spec } = await specDefault(t);
  t.after(() => spec.release?.());
  const file = callLog(t);
  const paid = await toolLedger(cap);
  const bound = spec.session.tools.find((x) => x.name === tool);
  assert.ok(bound, `${tool} bound by default: ${spec.session.tools.map((x) => x.name)}`);
  const answer = await bookedIn({ call: "c1", paid }, () => bound.call(args, { callId: "c1", signal: new AbortController().signal, attempt: 0 }));
  const charges = paidBookings(await paid.records()).filter((r) => r.kind === "agentrun.tool_cost" && r.call === "c1").map((r) => r.usd);
  return { answer, charges, sent: sent(file, path).length };
}
test("default web_fetch past the cap: refused, nothing sent to Parallel, nothing booked", async (t) => {
  const r = await run(t, 0.0005, "web_fetch", { url: "https://example.com/" }, "/v1/extract");
  assert.match(r.answer.text ?? "", /spend_cap_reached/, r.answer.text);
  assert.equal(r.sent, 0); assert.deepEqual(r.charges, []);
});
test("default web_fetch within the cap: sent once to Parallel and booked at $0.001", async (t) => {
  const r = await run(t, 1, "web_fetch", { url: "https://example.com/" }, "/v1/extract");
  assert.equal(r.sent, 1, r.answer.text);
  assert.equal(r.charges.length, 1); assert.ok(Math.abs(r.charges[0] - 0.001) < 1e-12, String(r.charges));
});
test("default web_search past the cap: refused unsent", async (t) => {
  const r = await run(t, 0.0005, "web_search", { objective: "widgets", n: 5 }, "/v1/search");
  assert.match(r.answer.text ?? "", /spend_cap_reached/, r.answer.text);
  assert.equal(r.sent, 0); assert.deepEqual(r.charges, []);
});
