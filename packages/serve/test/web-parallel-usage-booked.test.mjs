// A keyed Parallel web_fetch on a capped run's one ledger (paid-calls.ts paidRequest, the kernel cap's paidCalls): held
// at the extract's list price, then settled at the URLs Parallel's own `usage` says it billed. A URL Parallel lists in
// `errors` (a PDF it could not read: a 200, no results, an empty usage) books nothing; a page read books its URL; a
// 200 with no usage field books the hold, as before. Parallel is a fake send; the key is a canary; the network is a
// table.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import { createWeb } from "@parcha/agentrun-web";
import { bookedIn, paidRequest } from "../dist/paid-calls.js";
import { network } from "../../web/test/fixtures/fake-network.mjs";

const cap = await import("../../run-adapters/dist/kernel/cap/index.js");
const T0 = Date.parse("2026-11-29T18:00:00Z");
const PUBLIC = "http://public.example/report.pdf";
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const extracted = (url, { text, usage }) => new Response(JSON.stringify({
  extract_id: "extract_canary",
  results: text === undefined ? [] : [{ url, title: "Report", full_content: text }],
  errors: text === undefined ? [{ url, error_type: "fetch_error", http_status_code: 200, content: null }] : [],
  ...(usage === undefined ? {} : { usage }),
}), { status: 200, headers: { "content-type": "application/json" } });

/** A run capped at $1, its keyed Parallel a fake answering `answer(url)`, booked on the run's one ledger as serve books a
 *  web tool's request. */
async function cappedRun(answer) {
  const store = memorySessionStore();
  const paid = await cap.runCap({ sessions: store, capUsd: () => 1, now: () => T0, modelOf: () => undefined }).tools(await store.open(cap.TOOL_SESSION));
  const net = network();
  const guard = { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
  const send = async (_url, init) => answer(JSON.parse(init.body).urls[0]);
  const web = createWeb({ order: { search: ["parallel"], fetch: ["parallel"] }, keys: { parallel: "parallel-key-canary-77bb" }, send: { parallel: send }, guard, pay: paidRequest });
  return { paid, fetch: () => bookedIn({ call: "c1", paid }, () => web.fetch(PUBLIC)) };
}

test("a fetch Parallel lists in errors with an empty usage books nothing on the run's ledger", async () => {
  const run = await cappedRun((url) => extracted(url, { usage: [] }));
  const { answer } = await run.fetch();
  assert.equal(answer.ok, false);
  assert.equal(answer.parallel, "listed the URL in errors");
  near(run.paid.spentUsd(), 0, "Parallel billed no URL");
});

test("a page read books the URL Parallel's usage bills; a 200 with no usage field books the hold, never $0", async () => {
  const read = await cappedRun((url) => extracted(url, { text: "The report's text.", usage: [{ name: "sku_extract_excerpts", count: 1 }] }));
  assert.equal((await read.fetch()).answer.ok, true);
  near(read.paid.spentUsd(), 0.001, "one URL at the list price");
  const unsaid = await cappedRun((url) => extracted(url, { usage: undefined }));
  assert.equal((await unsaid.fetch()).answer.ok, false);
  near(unsaid.paid.spentUsd(), 0.001, "no usage field: the hold");
});
