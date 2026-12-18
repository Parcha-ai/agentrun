// fal's own billed units for a job (fal-gateway.ts): fal's result answer carries `X-Fal-Billable-Units`, the units fal
// charged for the request, set by the model's app and replayed on the queue's result read. The fal tool reads it on the
// result GET, through the model gateway or straight on fal's queue, and carries it on its answer (`billable_units`, next
// to `request_id`) and on the call's trace span. It records the figure only: no price and no booking moves by it. None, or
// one that does not read as a number of 0 or more, is null: never a guess.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localWorkspace } from "../dist/workspace/index.js";
import { bookedIn } from "../dist/paid-calls.js";
import { FAL_BILLABLE_UNITS_HEADER, FAL_PRICING, FAL_QUEUE_DIRECT, FAL_TOOL, falJob } from "../dist/fal-gateway.js";
import { traceSpans } from "../dist/run-trace.js";
import { piShaped, withPaidCosts } from "../dist/store-reads/journal.js";
import { timelineOf } from "../dist/timeline/index.js";

const BASE = "https://gw.example";
const KEY = "sk-run-key-1";
const FAL_KEY = "fal-server-key-1";
const MODEL = "fal-ai/flux/schnell";
const REQ = "4b9c1d2e-0f3a-4c5b-9d6e-7f8a9b0c1d2e";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 64 }, (_, i) => (i * 37) & 0xff)]);
const CDN = "https://v3.fal.media/files/zebra/out-1.png";
const SIZED = { prompt: "a zebra", image_size: "square_hd", num_images: 1 };
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }) };

const guard = {
  lookup: async () => ["93.184.216.34"],
  fetchImpl: async (url) => (url.href === CDN ? new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }) : new Response("Not here.", { status: 404 })),
};
/** An answer of `body` with `headers` beside its content type. */
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const fetchOf = (routes) => async (input, init = {}) => {
  const answer = routes[`${init.method ?? "GET"} ${String(input)}`];
  return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
};
const ledger = () => ({ admit: async () => ({}), settle: async () => {} });
const workspace = () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-units-")));
const RESULT = { images: [{ url: CDN, content_type: "image/png" }], seed: 7 };

/** A job on the gateway, its routes' answers as given: `submit`, `status` and `result` headers on each. */
const onGateway = ({ submit = {}, status = {}, result = {}, resultStatus = 200 } = {}) => ({
  [`POST ${BASE}/fal-submit/${MODEL}`]: json({ request_id: REQ }, 200, { "x-litellm-response-cost": "0.003", ...submit }),
  [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }, 200, status),
  [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]: json(resultStatus === 200 ? RESULT : { detail: "the model failed" }, resultStatus, result),
});
const gatewayJob = (routes, paid = ledger()) =>
  bookedIn({ call: "call-1", paid }, () => falJob({ model: MODEL, input: SIZED }, { base: BASE, key: () => KEY, models: [MODEL], prices: { prices: new Map([[MODEL, 0.003]]) }, wait: async () => {}, lengths: NO_DEFAULT, fetch: fetchOf(routes), work: workspace(), guard }));

/** A job straight on fal's queue on the server's own key, its result answered with `result` headers. */
const directJob = (result = {}) => {
  const routes = {
    [`GET ${FAL_PRICING}?endpoint_id=${encodeURIComponent(MODEL)}`]: json({ prices: [{ endpoint_id: MODEL, unit_price: 0.003, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false }),
    [`POST ${FAL_QUEUE_DIRECT}/${MODEL}`]: json({ request_id: REQ }),
    [`GET ${FAL_QUEUE_DIRECT}/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
    [`GET ${FAL_QUEUE_DIRECT}/fal-ai/flux/requests/${REQ}`]: json(RESULT, 200, result),
  };
  return bookedIn({ call: "call-1", paid: ledger() }, () => falJob({ model: MODEL, input: SIZED }, { route: "direct", base: FAL_QUEUE_DIRECT, key: () => FAL_KEY, models: [MODEL], wait: async () => {}, lengths: NO_DEFAULT, fetch: fetchOf(routes), work: workspace(), guard }));
};

test("the header is fal's, lower-cased as fetch reads it", () => {
  assert.equal(FAL_BILLABLE_UNITS_HEADER, "x-fal-billable-units");
});

test("gateway: fal's billed units on the result's answer are on the tool's answer, next to its request id; none is null", async () => {
  const units = await gatewayJob(onGateway({ result: { "X-Fal-Billable-Units": "3" } }));
  assert.equal(units.ok, true, JSON.stringify(units));
  assert.equal(units.request_id, REQ);
  assert.equal(units.billable_units, 3);
  assert.deepEqual(Object.keys(units).slice(0, 4), ["ok", "model", "request_id", "billable_units"], "next to the request id");
  assert.equal((await gatewayJob(onGateway({ result: { [FAL_BILLABLE_UNITS_HEADER]: "1.5" } }))).billable_units, 1.5, "a fraction, as a compute-second count is");

  const none = await gatewayJob(onGateway());
  assert.equal(none.ok, true, JSON.stringify(none));
  assert.ok("billable_units" in none, "said, as null");
  assert.equal(none.billable_units, null);
});

test("gateway: only the result's answer says it: the same header on the submit or a status read is not the job's units", async () => {
  const elsewhere = await gatewayJob(onGateway({ submit: { [FAL_BILLABLE_UNITS_HEADER]: "9" }, status: { [FAL_BILLABLE_UNITS_HEADER]: "9" } }));
  assert.equal(elsewhere.ok, true, JSON.stringify(elsewhere));
  assert.equal(elsewhere.billable_units, null);
});

test("gateway: a header that is not a number of 0 or more is null, never a guess", async () => {
  for (const said of ["", " ", "abc", "-1", "+2", "3 units", "0x10", "1e999", "Infinity", "NaN", "1,5", "2.", ".5"]) {
    const answer = await gatewayJob(onGateway({ result: { [FAL_BILLABLE_UNITS_HEADER]: said } }));
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.billable_units, null, `${JSON.stringify(said)} is no count`);
  }
  assert.equal((await gatewayJob(onGateway({ result: { [FAL_BILLABLE_UNITS_HEADER]: " 0 " } }))).billable_units, 0, "0 is a count, its spaces trimmed");
  assert.equal((await gatewayJob(onGateway({ result: { [FAL_BILLABLE_UNITS_HEADER]: "2.5e1" } }))).billable_units, 25);
});

test("gateway: a result fal answered with an error keeps the units its answer stated, beside the job's id", async () => {
  const failed = await gatewayJob(onGateway({ resultStatus: 422, result: { [FAL_BILLABLE_UNITS_HEADER]: "2" } }));
  assert.equal(failed.ok, false);
  assert.match(failed.error, /fal answered 422 for its result/);
  assert.deepEqual([failed.request_id, failed.billable_units], [REQ, 2]);
  assert.doesNotMatch(failed.error, /zero billable units|\$/);
});

test("a failed fal result reports zero units without quoting the submit price as a final charge", async () => {
  const routes = onGateway({ resultStatus: 422, result: { [FAL_BILLABLE_UNITS_HEADER]: "0" } });
  const settled = [];
  const paid = { ...ledger(), settle: async (_turn, usd) => { settled.push(usd); } };
  const answer = await gatewayJob(routes, paid);
  assert.equal(answer.ok, false);
  assert.equal(answer.request_id, REQ);
  assert.equal(answer.billable_units, 0);
  assert.deepEqual(settled, [0.003], "the runner still books the submit once");
  assert.match(answer.error, /422.*the model failed/);
  assert.match(answer.error, /zero billable units/);
  assert.match(answer.error, /settled usage/);
  assert.doesNotMatch(answer.error, /\$|charged|refunded/i);
});

test("an unknown unit count on a failed result implies neither zero units nor a final price", async () => {
  const answer = await gatewayJob(onGateway({ resultStatus: 500 }));
  assert.equal(answer.billable_units, null);
  assert.match(answer.error, /500.*settled usage/);
  assert.doesNotMatch(answer.error, /\$|charged|refunded|zero billable units/i);
});

test("a cut 422 retains the zero count and collection advice without claiming a charge", async () => {
  const answer = await gatewayJob({
    ...onGateway(),
    [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]: () => new Response(
      new ReadableStream({ start(controller) { controller.error(new Error("socket hang up")); } }),
      { status: 422, headers: { [FAL_BILLABLE_UNITS_HEADER]: "0" } },
    ),
  });
  assert.equal(answer.ok, false);
  assert.deepEqual([answer.request_id, answer.billable_units], [REQ, 0]);
  assert.match(answer.error, /socket hang up.*collect it.*zero billable units.*settled usage/);
  assert.doesNotMatch(answer.error, /\$|charged|refunded/i);
});

test("gateway: a result whose body fails after its header keeps the units the header stated; one with no answer says null", async () => {
  // The head arrives with the units, then the connection drops mid-body.
  const cutBody = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"images": ['));
      controller.error(new Error("socket hang up"));
    },
  }), { status: 200, headers: { "content-type": "application/json", [FAL_BILLABLE_UNITS_HEADER]: "3" } });
  const cut = await gatewayJob({ ...onGateway(), [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]: cutBody });
  assert.equal(cut.ok, false);
  assert.match(cut.error, /its result could not be read \(socket hang up\)/);
  assert.deepEqual([cut.request_id, cut.billable_units], [REQ, 3]);
  // No answer at all (the request itself failed): no header was read, so none.
  const lost = await gatewayJob({ ...onGateway(), [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]: () => { throw new TypeError("fetch failed"); } });
  assert.equal(lost.ok, false);
  assert.match(lost.error, /its result could not be read \(fetch failed\)/);
  assert.deepEqual([lost.request_id, lost.billable_units], [REQ, null]);
});

test("direct: fal's billed units on its own queue's result are on the answer; none is null; garbage is null", async () => {
  const units = await directJob({ [FAL_BILLABLE_UNITS_HEADER]: "4" });
  assert.equal(units.ok, true, JSON.stringify(units));
  assert.deepEqual([units.request_id, units.billable_units], [REQ, 4]);
  const none = await directJob();
  assert.deepEqual([none.ok, none.billable_units], [true, null]);
  const garbage = await directJob({ [FAL_BILLABLE_UNITS_HEADER]: "lots" });
  assert.deepEqual([garbage.ok, garbage.billable_units], [true, null]);
});

// The trace: a fal call's span says the units its answer carried (the tool result's details, which only a reader of the
// run sees); a fal call whose answer says none, or that has no answer yet, says null; no other tool's span has the field.
const T0 = Date.parse("2026-12-10T20:00:00.000Z");
const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } };
const asked = (id, ms, calls) => ({ id, conversationId: 0, kind: "pi.assistant", model: [{ role: "assistant", provider: "agentrun-session", model: "claude-sonnet-5-5", content: calls.map(([callId, name]) => ({ type: "toolCall", id: callId, name, arguments: {} })), usage, stopReason: "toolUse", timestamp: T0 + ms, durationMs: 50 }] });
const answered = (id, ms, callId, name, details) => ({ id, conversationId: 0, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: callId, toolName: name, content: [{ type: "text", text: JSON.stringify(details ?? "done") }], isError: false, timestamp: T0 + ms, ...(details === undefined ? {} : { details }) }] });

test("trace: a fal call's span carries its answer's billable_units; none, or no answer yet, is null; other tools' spans have no such field", () => {
  const entries = [
    asked(1, 0, [["f1", FAL_TOOL], ["f2", FAL_TOOL], ["f3", FAL_TOOL], ["f4", FAL_TOOL], ["r1", "read"]]),
    answered(2, 500, "f1", FAL_TOOL, { ok: true, model: MODEL, request_id: REQ, billable_units: 3, files: [], result: {} }),
    answered(3, 600, "f2", FAL_TOOL, { ok: true, model: MODEL, request_id: REQ, billable_units: null, files: [], result: {} }),
    // An answer written before the tool read the header: no field, so null.
    answered(4, 700, "f3", FAL_TOOL, { ok: true, model: MODEL, request_id: REQ, files: [], result: {} }),
    answered(5, 800, "r1", "read", { billable_units: 7 }),
  ];
  const spans = Object.fromEntries(traceSpans(timelineOf(withPaidCosts(piShaped(entries)), {}), entries).spans.filter((s) => s.kind === "tool").map((s) => [s.tool_use_id, s]));
  assert.equal(spans.f1.billable_units, 3);
  assert.equal(spans.f2.billable_units, null);
  assert.equal(spans.f3.billable_units, null);
  assert.equal(spans.f4.status, "running");
  assert.ok("billable_units" in spans.f4 && spans.f4.billable_units === null, "a fal call with no answer yet says null");
  assert.ok(!("billable_units" in spans.r1), "another tool's span has no such field, whatever its details say");
});
